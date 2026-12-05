"use server"

import { isPublicToken } from "@/lib/publicToken"
import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { lockFamilySubmissions } from "@/lib/familySubmissionLock"
import { revalidatePath } from "next/cache"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { canEdit } from "@/lib/roleGuard"
import { isValidPgId } from "@/lib/validation"
import { encrypt, safeDecrypt } from "@/lib/crypto"
import { encryptPersonFields } from "@/lib/personFields"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { generateInviteToken, hashInviteToken } from "@/lib/familyUpdateToken"
import { FamilyUpdatePayloadSchema, type FamilyUpdateMember, type FamilyUpdatePayload } from "@/lib/familyUpdatePayload"
import { encryptFamilyFields } from "@/lib/familyFields"
import { parseISODate } from "@/lib/formatting"
import { sendFamilyUpdateInviteEmail } from "@/lib/email"
import { verifyFormToken } from "@/lib/formToken"
import { rateLimit } from "@/lib/rateLimit"
import { headers } from "next/headers"
import type { Prisma } from "@/lib/generated/prisma/client"
import type { ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { PUBLIC_FEATURE_OFF_MESSAGE } from "@/lib/features"
import { rateKeyFromHeaders } from "@/lib/clientIp"

// Thrown inside the approval transaction when the atomic PENDING→APPROVED claim
// matches 0 rows (a concurrent approval already won). Caught to return a clean
// message instead of surfacing an unexpected 500.
class AlreadyReviewedError extends Error {}

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** Email a family an update-form invite. Editors only. */
export async function sendFamilyUpdateInvite(
  familyId: number,
  email: string
): Promise<ActionResultWithSuccess> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  if (!isValidPgId(familyId)) return { error: "Family not found" }
  if (typeof email !== "string") return { error: "A valid email address is required" }
  // After cheap argument checks so malformed calls skip the feature-settings read.
  const off = await featureGuard("familyUpdates")
  if (off) return off

  const family = await prisma.family.findUnique({ where: { id: familyId }, select: { id: true, name: true, archivedAt: true } })
  // An archived family's link would only show "expired": refuse instead of wasting an email.
  if (!family || family.archivedAt) return { error: "Family not found" }

  const parsedEmail = z.string().email().max(255).safeParse(email.trim())
  if (!parsedEmail.success) return { error: "A valid email address is required" }

  // One unreviewed submission at a time: if a member already submitted an
  // update that's still PENDING, don't mint a second invite. Otherwise a second
  // submission (built from a different snapshot) can be approved out of order and
  // silently overwrite the newer one's PII with stale values. Review or reject the
  // outstanding submission first.
  const pending = await prisma.familyUpdateSubmission.findFirst({
    where: { familyId, status: "PENDING" }, select: { id: true },
  })
  if (pending)
    return { error: "This family already has a submitted update awaiting review. Review or reject it before sending another invite." }

  const rawToken = generateInviteToken()
  const tokenHash = hashInviteToken(rawToken)

  // Build the invite link off AUTH_URL and validate it BEFORE revoking the
  // existing invite — a misconfigured AUTH_URL would otherwise leave the family
  // with no live invite and mail an "undefined/..." link.
  let url: string
  try {
    url = new URL(`/family/update/${rawToken}`, process.env.AUTH_URL).toString()
  } catch {
    return { error: "Server misconfiguration: AUTH_URL is not set or invalid" }
  }

  const created = await prisma.familyUpdateInvite.create({
    data: {
      familyId,
      tokenHash,
      email: encrypt(parsedEmail.data),
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      createdById: actorId(session),
    },
    select: { id: true },
  })

  // Send BEFORE superseding the old invite: if the email fails, the family keeps its
  // working link and the unsent new invite is revoked.
  try {
    await sendFamilyUpdateInviteEmail(parsedEmail.data, url, family.name)
  } catch {
    await prisma.familyUpdateInvite.update({ where: { id: created.id }, data: { status: "REVOKED" } })
    return { error: "The invite email could not be sent. The previous link (if any) is still valid. Please try again." }
  }

  // One live invite per family: supersede only OLDER outstanding SENT invites so an old
  // forwarded link can't coexist with the new one, and overlapping resends can't revoke
  // each other (the newest invite always stays SENT).
  await prisma.familyUpdateInvite.updateMany({
    where: { familyId, status: "SENT", id: { lt: created.id } }, data: { status: "REVOKED" },
  })

  // Audit-only: the invite email already left, so an audit failure must not roll back the supersede.
  await logAudit(actorId(session), "FAMILY_INVITE_SENT", "Family", familyId)
  revalidatePath(`/families/${familyId}`)
  return { success: "Invite sent" }
}

type SubmitInput = {
  token: string
  website?: string   // honeypot
  formToken?: string // signed timing token
  payload: unknown
}

class InviteNoLongerValid extends Error {}

// Thrown inside the submit transaction when the family already has a PENDING submission.
// Rolls back the SENT→SUBMITTED invite claim so the link stays usable once staff review.

class SubmissionAlreadyPending extends Error {}

// Thrown when a merge reparented the invite to another family after it was read; the submit
// retries holding the new family's lock.
class InviteFamilyMoved extends Error {
  constructor(readonly familyId: number) { super("invite family moved") }
}

/** Retries after an invite is reparented by a merge (each retry needs another merge to land). */
const MAX_FAMILY_MOVES = 3
/**
 * Applies a family's self-service update submitted through an invite link: validates the invite
 * and payload, throttles per client IP and records the change for staff review.
 * @param input the invite token plus the submitted payload
 * @returns success, or an error message safe to show the submitter
 */
export async function submitFamilyUpdate(input: SubmitInput): Promise<ActionResultWithSuccess> {
  // Honeypot: a real user never fills the hidden "website" field. Generic error.
  if (input.website && input.website.trim().length > 0) return { error: "Submission failed" }

  // Malformed token (wrong type, alphabet or length): refused before any rate-limit bucket or DB read.
  if (!isPublicToken("familyInvite", input.token)) return { error: "This link is no longer valid." }

  // Proxy-derived IP only (CLIENT_IP_HEADER, else rightmost x-forwarded-for); never client-supplied,
  // so a caller cannot choose its own rate-limit bucket. Keyed on "unknown" when no IP is available.
  const ip = rateKeyFromHeaders(await headers())

  // 5 submits / IP / 10 min — generous for a human, throttles scripted abuse.
  // A known IP always gets its own bucket, which the caller cannot dodge by varying the token.
  // With no IP available (all visitors would share "unknown"), fall back to a per-token bucket
  // so one visitor cannot exhaust every family's allowance.
  const tokenKey = hashInviteToken(input.token).slice(0, 16)
  const rateKey = ip === "unknown" ? `familyUpdate:unknown:${tokenKey}` : `familyUpdate:${ip}`
  if (!rateLimit(rateKey, 5, 10 * 60_000)) return { error: "Too many requests" }
  // Public form: generic message, never the admin wording.
  if (await featureGuard("familyUpdates")) return { error: PUBLIC_FEATURE_OFF_MESSAGE }

  // Timing trap: reject missing/forged/too-fast/stale tokens.
  if (verifyFormToken(input.formToken, Date.now()) !== "ok") {
    return { error: "Your session expired. Please refresh and try again." }
  }

  const invite = await prisma.familyUpdateInvite.findUnique({
    where: { tokenHash: hashInviteToken(input.token) },
    include: { family: { select: { archivedAt: true } } },
  })
  // Token not found or expired — these don't race (expiry is immutable once set).
  if (!invite || invite.expiresAt < new Date()) {
    return { error: "This link is no longer valid." }
  }
  // a stale invite for a family archived (soft-deleted) after the
  // invite was sent must not be accepted — same generic message as an
  // expired/revoked link so a public caller can't distinguish the reason.
  if (invite.family?.archivedAt) {
    return { error: "This link is no longer valid." }
  }

  const parsed = FamilyUpdatePayloadSchema.safeParse(input.payload)
  if (!parsed.success) return { error: "Please check the form — some required fields are missing." }

  // Lock order everywhere: family submission advisory lock FIRST, then row locks (the invite
  // claim below; a merge's invite reparent). The advisory lock is taken on the family the invite
  // pointed at when read; a merge may have reparented it since, so re-read under the lock and
  // retry on the new family. Plain reads take no row lock, so this cannot deadlock a merge.
  let submitted = false
  let lockFamilyId = invite.familyId
  try {
    for (let attempt = 0; attempt < MAX_FAMILY_MOVES; attempt++) {
      try {
        submitted = await prisma.$transaction(async (tx) => {
          await lockFamilySubmissions(tx, lockFamilyId)
          // A merge may have reparented this invite (and deleted its source family) since the
          // pre-check read; a merge of this family needs the lock we now hold, so what we read
          // here stays true until we commit.
          const current = await tx.familyUpdateInvite.findUnique({
            where: { id: invite.id },
            select: { familyId: true, family: { select: { archivedAt: true } } },
          })
          if (!current || current.family?.archivedAt) throw new InviteNoLongerValid()
          if (current.familyId !== lockFamilyId) throw new InviteFamilyMoved(current.familyId)
          // Status check inside the transaction — concurrent requests with the same token both
          // pass the pre-check, but only the first atomically flips SENT→SUBMITTED.
          const updated = await tx.familyUpdateInvite.updateMany({
            where: { id: invite.id, status: "SENT" },
            data: { status: "SUBMITTED", submittedAt: new Date() },
          })
          if (updated.count === 0) return false
          // One PENDING submission per family: check under the lock, so two links used in the
          // invite-resend window can't both insert (stale data could be approved out of order).
          const pending = await tx.familyUpdateSubmission.findFirst({
            where: { familyId: lockFamilyId, status: "PENDING" }, select: { id: true },
          })
          if (pending) throw new SubmissionAlreadyPending()
          await tx.familyUpdateSubmission.create({
            data: {
              familyId: lockFamilyId,
              inviteId: invite.id,
              // Encrypt the PII-bearing payload at rest — stored as a JSON
              // string scalar; readers decrypt via readSubmissionPayload().
              payload: encrypt(JSON.stringify(parsed.data)),
              status: "PENDING",
            },
          })
          return true
        })
        break
      } catch (e) {
        if (!(e instanceof InviteFamilyMoved)) throw e
        lockFamilyId = e.familyId
      }
    }
  } catch (e) {
    if (e instanceof SubmissionAlreadyPending)
      return { error: "An update for this family is already awaiting review. Please try again after the office has reviewed it." }
    if (!(e instanceof InviteNoLongerValid)) throw e
    submitted = false
  }
  if (!submitted) return { error: "This link is no longer valid." }

  return { success: "submitted" }
}

// Map an allowlisted member to a Prisma person payload — disallowed fields are
// already absent (schema dropped them), but we build the object explicitly so
// nothing extra can slip through even if the schema changes.
function memberToPersonData(m: FamilyUpdateMember) {
  const d: Record<string, unknown> = {
    title: m.title ?? null, firstName: m.firstName, middleName: m.middleName ?? null,
    lastName: m.lastName, suffix: m.suffix ?? null, gender: m.gender ?? null,
    dateOfBirth: m.dateOfBirth ?? null, email: m.email ?? null, mobile: m.mobile ?? null,
    workPhone: m.workPhone ?? null, homePhone: m.homePhone ?? null,
  }
  encryptPersonFields(d)
  return d
}

// Payload is encrypted at rest; decode before validating. Legacy rows stored a
// plaintext JSON object — fall through to it when not an enc string. Re-validates
// through the allowlist even on decode success — it is untrusted user input even
// now (defence in depth; the trust boundary is re-applied at apply).
function decodeSubmissionPayload(payload: unknown): { data: FamilyUpdatePayload } | { error: string } {
  let raw: unknown = payload
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(safeDecrypt(raw))
    } catch {
      return { error: "This submission is malformed and cannot be applied." }
    }
  }
  const parsed = FamilyUpdatePayloadSchema.safeParse(raw)
  if (!parsed.success) return { error: "This submission is malformed and cannot be applied." }
  return { data: parsed.data }
}

// Applies each allowlisted member to the family — update for an existing
// person (ownership-guarded), create otherwise. Same order/semantics as the
// inline loop it replaces.
async function applyFamilyUpdateMembers(
  tx: Prisma.TransactionClient,
  familyId: number,
  members: FamilyUpdateMember[]
) {
  for (const m of members) {
    const data = memberToPersonData(m)
    if (m.personId) {
      // Ownership guard: only update a Person that belongs to this family AND
      // is still active. Without the archivedAt filter, a self-update payload
      // carrying an archived member's personId would silently overwrite that
      // soft-deleted record's PII. A non-match (archived / wrong family
      // / deleted) matches 0 rows → P2025 → the "no longer exist" path below.
      await tx.person.update({ where: { id: m.personId, familyId, archivedAt: null }, data })
    } else {
      await tx.person.create({
        data: { ...data, familyId, consentUpdatedAt: new Date() } as Prisma.PersonUncheckedCreateInput,
      })
    }
  }
}

// Maps a caught approval error to a user-facing message, or undefined to
// signal the caller should rethrow (an unexpected error).
function mapApprovalError(e: unknown): string | undefined {
  if (e instanceof AlreadyReviewedError) return "This submission has already been reviewed."
  const code = typeof e === "object" && e !== null && "code" in e ? (e as { code?: unknown }).code : undefined
  if (code === "P2002") {
    return "A member with the same name already exists in this family. Resolve it before approving."
  }
  // a referenced Person may have been deleted or moved to a different
  // family between submission and approval — the ownership-guarded
  // `person.update` above then matches 0 rows and Prisma throws P2025.
  if (code === "P2025") {
    return "One or more people in this update no longer exist. Ask the family to resubmit."
  }
  return undefined
}

/** Approve a submitted family update. Editors only. */
export async function approveFamilyUpdate(submissionId: number): Promise<ActionResultWithSuccess> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("familyUpdates")
  if (off) return off

  const submission = await prisma.familyUpdateSubmission.findUnique({
    where: { id: submissionId },
    include: { family: { select: { archivedAt: true } } },
  })
  if (!submission) return { error: "Submission not found" }
  if (submission.status !== "PENDING") return { error: "This submission has already been reviewed." }
  // defense in depth — the family could have been archived after the
  // submission was created but before an admin reviewed it. Approving would
  // resurrect PII into a soft-deleted family, so block it here too.
  if (submission.family?.archivedAt) {
    return { error: "This family has been archived and can no longer be updated." }
  }

  const decoded = decodeSubmissionPayload(submission.payload)
  if ("error" in decoded) return { error: decoded.error }

  const famContact = decoded.data.family
  // Reuse family.ts's encryptFamilyFields so the encrypted-field list
  // stays in one place — mutates famData in place, encrypting truthy fields.
  const famData: {
    address: string | null; suburb: string | null; suburbHash?: string | null; state: string | null
    postcode: string | null; homePhone: string | null
    marriageDate: Date | null
  } = {
    address: famContact.address ?? null, suburb: famContact.suburb ?? null,
    state: famContact.state ?? null, postcode: famContact.postcode ?? null,
    homePhone: famContact.homePhone ?? null,
    marriageDate: null,
  }
  // Encrypts only the PII string fields in place; marriageDate is a DateTime
  // (like joinedDate) and stays plaintext — set it after, from the ISO string.
  encryptFamilyFields(famData)
  famData.marriageDate = parseISODate(famContact.marriageDate)

  try {
    await prisma.$transaction(async (tx) => {
      // Atomically claim PENDING→APPROVED before touching members. The status
      // check at line 178 is outside the transaction, so two concurrent
      // approvals could both pass it and each insert the members. The guarded
      // updateMany matches 0 rows for the loser, aborting it before any writes
      // — no duplicate members.
      const claimed = await tx.familyUpdateSubmission.updateMany({
        where: { id: submissionId, status: "PENDING" },
        data: { status: "APPROVED", reviewedById: actorId(session), reviewedAt: new Date() },
      })
      if (claimed.count === 0) throw new AlreadyReviewedError()
      await tx.family.update({ where: { id: submission.familyId }, data: famData })
      await applyFamilyUpdateMembers(tx, submission.familyId, decoded.data.members)
      await logAuditGuardedTx(tx, actorId(session), "FAMILY_UPDATE_APPROVED", "Family", submission.familyId, { submissionId })
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "approveFamilyUpdate", "Another change was in progress. Please try again.")
    if (audited) return audited
    const message = mapApprovalError(e)
    if (message) return { error: message }
    throw e
  }

  revalidatePath(`/families/${submission.familyId}`)
  revalidatePath("/families/updates")
  return { success: "Changes applied" }
}

/** Reject a submitted family update. Editors only. */
export async function rejectFamilyUpdate(submissionId: number, note?: string): Promise<ActionResultWithSuccess> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("familyUpdates")
  if (off) return off

  const submission = await prisma.familyUpdateSubmission.findUnique({ where: { id: submissionId } })
  if (!submission) return { error: "Submission not found" }
  if (submission.status !== "PENDING") return { error: "This submission has already been reviewed." }

  // Atomically claim PENDING→REJECTED. The status check above is outside any
  // transaction, so a concurrent approveFamilyUpdate could flip PENDING→APPROVED
  // (applying the members) in the window before this write — an unconditional
  // update would then clobber it back to REJECTED. The guarded updateMany matches
  // 0 rows once someone else has moved it off PENDING, mirroring approve.
  const reviewNote = note?.trim().slice(0, 1000) || null
  let claimed: number
  try {
    claimed = await prisma.$transaction(async (tx) => {
    const updated = await tx.familyUpdateSubmission.updateMany({
      where: { id: submissionId, status: "PENDING" },
      data: {
        status: "REJECTED",
        // Free-text reviewer note: encrypted at rest. Read it back via readReviewNote (src/lib/reviewNote.ts).
        reviewNote: reviewNote ? encrypt(reviewNote) : null,
        reviewedById: actorId(session),
        reviewedAt: new Date(),
      },
    })
    if (updated.count === 0) return 0
    // revoke the invite token in the same transaction. Without this,
    // the public link's invite row stays SENT forever — the invite's only
    // other status writers are re-invite supersede and first-submit, so a
    // rejected submission left the public page rendering "awaiting review"
    // indefinitely with no way to signal the outcome or issue a fresh link
    // under the same URL. REVOKED reuses the existing "link no longer valid"
    // branch the public page already handles.
    await tx.familyUpdateInvite.update({
      where: { id: submission.inviteId },
      data: { status: "REVOKED" },
    })
    await logAuditGuardedTx(tx, actorId(session), "FAMILY_UPDATE_REJECTED", "Family", submission.familyId, { submissionId })
    return updated.count
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "rejectFamilyUpdate", "Another change was in progress. Please try again.")
    if (audited) return audited
    throw e
  }
  if (claimed === 0) return { error: "This submission has already been reviewed." }
  // Revalidate the family detail page too (parity with approveFamilyUpdate) so
  // its pending-submission indicator clears immediately after a rejection.
  revalidatePath(`/families/${submission.familyId}`)
  revalidatePath("/families/updates")
  return { success: "Submission rejected" }
}
