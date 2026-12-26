"use server"

import { resolveMergedRole } from "@/lib/membershipMerge"
import { revalidatePath } from "next/cache"
import { isValidSignatureDataUrl } from "@/lib/signatureImage"
import { headers } from "next/headers"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { requireRole } from "@/lib/requireRole"
import { logger } from "@/lib/logger"
import { canEdit } from "@/lib/roleGuard"
import { encrypt, safeDecrypt, hmacEmail, hmacMobile } from "@/lib/crypto"
import { encryptPersonFields } from "@/lib/personFields"
import { verifyTurnstile } from "@/lib/turnstile"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { rateLimit } from "@/lib/rateLimit"
import { sendMembershipNotificationEmail } from "@/lib/email"
import { renderMembershipPdf } from "@/lib/pdf/MembershipPdf"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { encryptFamilyFields } from "@/lib/familyFields"
import { isP2002, isValidPgId } from "@/lib/validation"
import { sydneyToday } from "@/lib/dates"
import { Prisma } from "@/lib/generated/prisma/client"
import { membershipSubmitSchema, firstIssueMessage, encryptPayload, readPayload, buildNotesBlock, deriveFamilyName, splitPhoneEmail, type MembershipPayload } from "@/lib/membership"
import { getChurchSettings } from "@/lib/churchSettings"
import { getMembershipSettings } from "@/lib/membershipSettings"
import { getLetterSettings } from "@/lib/letterSettings"
import type { Gender, FamilyRole } from "@/lib/generated/prisma/enums"
import type { ActionResultWithSuccess } from "./types"
import { assertFeature, featureGuard } from "@/lib/featureFlags"
import { PUBLIC_FEATURE_OFF_MESSAGE } from "@/lib/features"
import { resolveClientIp } from "@/lib/clientIp"

const MAX_SIGNATURE_LEN = 300_000 // ~225 KB of base64

// Thrown inside the approval transaction when the atomic PENDING→APPROVED claim
// matches 0 rows (a concurrent review already won). Caught to return a clean
// message instead of retrying or surfacing a 500.
class AlreadyReviewedError extends Error {}

// Thrown inside the approval transaction when a merge targets a soft-archived
// family. Caught to return a clear message instead of the generic
// P2002 retry text. The match UI already filters archivedAt — this is the
// defense-in-depth guard for a directly-supplied familyId.
class ArchivedFamilyError extends Error {}

// Thrown inside a merge approval when a seed's exact name matches an ARCHIVED member of the
// target family: Person is unique on (familyId, firstName, lastName) including archived rows,
// so the insert would fail. Caught to return a clear message instead of a concurrency error.
class ArchivedMemberNameError extends Error {
  constructor(readonly names: string[], readonly roleConflicts: string[] = []) {
    super("archived member name collision")
  }
}

type FieldLabels = { homeAddress: string; arrivalDate: string }
type SubmitMembershipInput = { payload: unknown; signature: string; turnstileToken?: string; website?: string; renderedLabels?: FieldLabels }
// updatedLabels: the overseas-field labels changed since the form was
// rendered — the client swaps them in and keeps the applicant's typed data.
type SubmitMembershipResult = ActionResultWithSuccess | { error: string; updatedLabels: FieldLabels } | { error: string; field: string }

/** Public membership form submit: honeypot → in-memory per-IP throttle → feature check (generic wording) → validation → Turnstile → per-IP and per-email DB quotas. */
export async function submitMembershipApplication(input: SubmitMembershipInput): Promise<SubmitMembershipResult> {
  // Honeypot — silent bots fill hidden field.
  if (input.website && input.website.trim().length > 0) return { error: "Submission failed" }

  // Real client IP from the trusted reverse proxy (CLIENT_IP_HEADER, else rightmost x-forwarded-for) —
  // a client cannot set its own, so input.ip is never used.
  // ip: validated (Turnstile remoteip); rateKey: bucket key (IPv4 or IPv6 /64, else "unknown").
  const { ip, key: rateKey } = resolveClientIp(await headers())
  // Generous in-memory throttle before the feature read, so a flooding host
  // never reaches the settings table. The real quotas below are spent only
  // once a submission is valid and verified.
  if (!await rateLimit(`membership:pre:${rateKey}`, 30, 60_000)) return { error: "Too many submissions. Please try again later." }
  // Public form: generic message, never the admin wording.
  if (await featureGuard("memberships")) return { error: PUBLIC_FEATURE_OFF_MESSAGE }

  if (typeof input.signature !== "string" || !input.signature.startsWith("data:image/")) return { error: "Signature is required" }
  if (input.signature.length > MAX_SIGNATURE_LEN) return { error: "Signature image too large" }
  if (!isValidSignatureDataUrl(input.signature)) return { error: "Signature must be a PNG or JPEG image" }

  const parsed = membershipSubmitSchema.safeParse(input.payload)
  if (!parsed.success) return firstIssueMessage(parsed.error)

  // Server-read floor — the client-side check is UX only.
  const membershipSettings = await getMembershipSettings()
  const { minDues } = membershipSettings
  if (minDues != null && parsed.data.subscription.monthlyAmount < minDues) {
    return { error: `Monthly subscription must be at least $${minDues}.` }
  }

  // Stale-label guard: an admin changed a label after this form was
  // rendered, so the label we'd stamp differs from the one the applicant saw.
  // Checked before Turnstile so the single-use token isn't burned. Absent
  // renderedLabels (a pre-deploy cached bundle) skips the check.
  const currentLabels: FieldLabels = { homeAddress: membershipSettings.homeAddressLabel || "", arrivalDate: membershipSettings.arrivalDateLabel || "" }
  const shown = input.renderedLabels
  if (shown && (shown.homeAddress !== currentLabels.homeAddress || shown.arrivalDate !== currentLabels.arrivalDate)) {
    return { error: "This form was updated while you were filling it in. Please check your answers and submit again.", updatedLabels: currentLabels }
  }

  const ok = await verifyTurnstile(input.turnstileToken, ip)
  if (!ok) return { error: "Verification failed. Please try again." }

  // Two independent windows: per-IP (blocks a single host flooding many
  // emails) and per-email (blocks resubmitting the same identity).
  // Keyed on the blind index so the applicant's address is not stored in plain text in RateLimit (AUD-2-06).
  const email = parsed.data.personal.email.toLowerCase()
  if (!(await dbRateLimit(`membership:ip:${rateKey}`, 10, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }
  if (!(await dbRateLimit(`membership:email:${hmacEmail(email)}`, 3, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }

  const p: MembershipPayload = {
    ...parsed.data,
    fieldLabels: {
      homeAddress: membershipSettings.homeAddressLabel || null,
      arrivalDate: membershipSettings.arrivalDateLabel || null,
    },
  }
  await prisma.membershipApplication.create({
    data: {
      payload: encryptPayload(p),
      signature: encrypt(input.signature),
      applicantName: p.personal.name.trim(),
      email: encrypt(p.personal.email),
      emailHash: hmacEmail(p.personal.email),
      mobile: p.personal.mobile ? encrypt(p.personal.mobile) : null,
      mobileHash: p.personal.mobile ? hmacMobile(p.personal.mobile) : null,
      placeSigned: p.declaration.place ?? null,
      signedDate: p.declaration.date ? new Date(p.declaration.date) : null,
      monthlyDues: p.subscription.monthlyAmount.toString(),
    },
  })

  // Fire-and-forget — never block or fail the submission on PDF/email error.
  // Renders the completed application to a PDF and attaches it to the secretary
  // notification. A PDF failure still sends the (link-only) email.
  void (async () => {
    const [{ name: churchName, address: churchAddress }, { signerTitle }] = await Promise.all([getChurchSettings(), getLetterSettings()])
    const { parishFields, homeAddressLabel, arrivalDateLabel } = membershipSettings
    const pdf = await renderMembershipPdf({ payload: p, signature: input.signature, churchName, churchAddress, parishFields, signerTitle, homeAddressLabel, arrivalDateLabel }).catch(
      () => undefined
    )
    await sendMembershipNotificationEmail(p.personal.name.trim(), pdf)
  })().catch(() => {})

  return { success: "Thank you — your membership form has been received. The parish office will be in touch." }
}

export type MatchCandidate = { familyId: number; familyName: string; reason: "email" | "mobile" | "surname"; memberCount: number }

/** Find existing families matching a membership application. Editors only. */
export async function findMembershipMatches(applicationId: number): Promise<MatchCandidate[]> {
  // Exported from a "use server" module → a directly-callable endpoint. Without
  // this gate any caller could enumerate families by guessing application ids
  // (IDOR). Staff-only, same guard as the review page that consumes it.
  const session = await auth()
  if (!canEdit(session?.user?.role)) return []
  await assertFeature("memberships")

  const app = await prisma.membershipApplication.findUnique({
    where: { id: applicationId },
    select: { emailHash: true, mobileHash: true, applicantName: true },
  })
  if (!app) return []

  const out: MatchCandidate[] = []
  const seen = new Set<number>()
  type Hit = { familyId: number; family: { name: string; _count: { people: number } } }
  const push = (h: Hit, reason: MatchCandidate["reason"]) => {
    if (seen.has(h.familyId)) return
    seen.add(h.familyId)
    out.push({ familyId: h.familyId, familyName: h.family.name, reason, memberCount: h.family._count.people })
  }
  // memberCount = active (non-archived) people only, shown so staff can size up the target family.
  const sel = { familyId: true, family: { select: { name: true, _count: { select: { people: { where: { archivedAt: null } } } } } } } as const

  if (app.emailHash) {
    for (const p of await prisma.person.findMany({ where: { emailHash: app.emailHash, archivedAt: null }, select: sel }))
      push(p, "email")
  }
  if (app.mobileHash) {
    for (const p of await prisma.person.findMany({ where: { mobileHash: app.mobileHash, archivedAt: null }, select: sel }))
      push(p, "mobile")
  }
  const surname = app.applicantName.trim().split(/\s+/).pop() ?? ""
  if (surname) {
    for (const p of await prisma.person.findMany({ where: { lastName: { equals: surname, mode: "insensitive" }, archivedAt: null }, select: sel, take: 10 }))
      push(p, "surname")
  }
  return out.slice(0, 10)
}

type PersonSeed = {
  firstName: string
  lastName: string
  role: FamilyRole
  gender: Gender | null
  dateOfBirth: string | null
  email: string | null
  mobile: string | null
  homePhone: string | null
  profession: string | null
  motherParish: string | null
  maritalStatus: string | null
}

// Split a free-text "First Middle Last" into first + last. Single-token names
// repeat the token as the last name so the (familyId, firstName, lastName)
// unique key still has a value.
function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/)
  const firstName = parts[0] ?? name.trim()
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : firstName
  return { firstName, lastName }
}

function toGender(s: string | null): Gender | null {
  if (!s) return null
  const v = s.toUpperCase()
  if (v === "MALE" || v === "M") return "MALE"
  if (v === "FEMALE" || v === "F") return "FEMALE"
  return "OTHER"
}

// Every person the form describes, in register order: applicant (HEAD), spouse,
// children, dependents. Values are plaintext here; encryption happens on write.
function personSeeds(p: MembershipPayload): PersonSeed[] {
  const seeds: PersonSeed[] = []
  seeds.push({
    ...splitName(p.personal.name), role: "HEAD", gender: p.personal.gender, dateOfBirth: p.personal.dateOfBirth,
    email: p.personal.email, mobile: p.personal.mobile, homePhone: null,
    profession: p.personal.qualificationProfession, motherParish: p.personal.motherParish, maritalStatus: p.personal.maritalStatus,
  })
  if (p.spouse) {
    seeds.push({
      ...splitName(p.spouse.name), role: "SPOUSE", gender: null, dateOfBirth: p.spouse.dateOfBirth,
      email: p.spouse.email, mobile: null, homePhone: null,
      profession: null, motherParish: p.spouse.parish, maritalStatus: null,
    })
  }
  for (const c of p.children) seeds.push({ ...splitName(c.name), role: "CHILD", gender: toGender(c.sex), dateOfBirth: c.dateOfBirth, ...splitPhoneEmail(c.phoneEmail), homePhone: null, profession: c.occupation ?? null, motherParish: null, maritalStatus: null })
  for (const d of p.dependents) seeds.push({ ...splitName(d.name), role: "OTHER", gender: toGender(d.sex), dateOfBirth: d.dateOfBirth, email: null, mobile: null, homePhone: null, profession: null, motherParish: null, maritalStatus: null })
  return seeds
}

// Build a Person create payload, encrypting the at-rest fields (email + blind
// index, dateOfBirth, mobile, homePhone) via the shared encryptPersonFields (src/lib/personFields.ts). profession /
// maritalStatus are encrypted at rest (audit AUD-1-17); motherParish stays plaintext.
function personCreateData(familyId: number, s: PersonSeed) {
  const data: Record<string, unknown> = {
    familyId, firstName: s.firstName, lastName: s.lastName, role: s.role, classification: "MEMBER",
  }
  if (s.gender) data.gender = s.gender
  if (s.dateOfBirth) data.dateOfBirth = s.dateOfBirth
  if (s.email) data.email = s.email
  if (s.mobile) data.mobile = s.mobile
  if (s.homePhone) data.homePhone = s.homePhone
  if (s.profession) data.profession = s.profession
  if (s.motherParish) data.motherParish = s.motherParish
  if (s.maritalStatus) data.maritalStatus = s.maritalStatus
  // Shared helper encrypts the at-rest fields and sets both blind indexes
  // (findMembershipMatches relies on emailHash/mobileHash).
  encryptPersonFields(data)
  return data
}

// Family.name is unique. On "create new" a same-surname family may already
// exist (common at a church) — disambiguate with the head's first name, then a
// counter, so approval never dies on a unique-constraint violation.
async function uniqueFamilyName(tx: { family: { findFirst: (a: unknown) => Promise<{ id: number } | null> } }, base: string, headFirstName: string): Promise<string> {
  const candidates = [base, `${headFirstName} ${base}`]
  for (const name of candidates) {
    if (!(await tx.family.findFirst({ where: { name } }))) return name
  }
  let n = 2
   
  while (true) {
    const name = `${base} (${n})`
    if (!(await tx.family.findFirst({ where: { name } }))) return name
    n++
  }
}

const FAMILY_FILL_FIELDS = ["address", "suburb", "state", "postcode"] as const

type MergeableFamily = {
  address: string | null
  suburb: string | null
  state: string | null
  postcode: string | null
  marriageDate: Date | null
  monthlyDues: Prisma.Decimal | null
  notes: string | null
  intakeNotes: string | null
}

/**
 * Build the Family.update patch for a merge approval: fill only blank contact
 * fields (never clobber existing data, encrypting the new values same as
 * person.ts), carry over marriageDate/monthlyDues if still unset, and append
 * the new notes to the existing (decrypted) staff-only intakeNotes block.
 * @param fam the target family row
 * @param p the validated application payload
 * @param marriageDate parsed spouse marriage date, if any
 * @param dues the application's monthly dues, if any
 * @param notes the new intake block (empty leaves intakeNotes untouched)
 * @returns the data for `family.update`
 */
function buildFamilyPatch(
  fam: MergeableFamily,
  p: MembershipPayload,
  marriageDate: Date | null,
  dues: Prisma.Decimal | null,
  notes: string,
): Record<string, unknown> {
  const fill: Record<string, string | null> = {}
  for (const field of FAMILY_FILL_FIELDS) {
    if (!fam[field] && p.personal[field]) fill[field] = p.personal[field]
  }
  encryptFamilyFields(fill as never)
  const patch: Record<string, unknown> = { ...fill }
  if (!fam.marriageDate && marriageDate) patch.marriageDate = marriageDate
  if (fam.monthlyDues == null && dues != null) patch.monthlyDues = dues
  // Family.notes is encrypted at rest. Decrypt the existing note before
  // concatenating, then re-encrypt the whole block — concatenating raw
  // ciphertext with the plaintext note (and storing it unencrypted) both
  // corrupts the existing note and leaks the new PII in cleartext.
  // An empty intake block (no note-worthy fields) leaves the existing note untouched.
  if (notes) {
    // AUD-5-09: the intake block goes to the staff-only column, not the VIEWER-visible notes.
    const existingNotes = fam.intakeNotes ? safeDecrypt(fam.intakeNotes) : ""
    // Not capped: intakeNotes is never edited through the family form, so its 2000-char limit does not apply,
    // and cutting would silently drop the newest application's details.
    patch.intakeNotes = encrypt(existingNotes ? `${existingNotes}\n\n${notes}` : notes)
  }
  return patch
}

// Only ACTIVE members count as "already present" — an archived person with
// the same name must not suppress creating the new active member, which
// would leave the applicant with no active Person row. But Person is unique on
// (familyId, firstName, lastName) with a case-sensitive match that includes archived
// rows, so an exact-name archived member blocks the insert: fail with a clear message.
async function insertMissingMembers(
  tx: Pick<Prisma.TransactionClient, "person">,
  familyId: number,
  seeds: PersonSeed[],
): Promise<void> {
  const rows = await tx.person.findMany({ where: { familyId }, select: { firstName: true, lastName: true, role: true, archivedAt: true } })
  const existing = rows.filter((e) => !e.archivedAt)
  const archived = rows.filter((e) => e.archivedAt)
  const exact = (f: string, l: string) => JSON.stringify([f, l]) // names may contain "|"
  // Exact, like the DB unique constraint: a case-only variant is a different Person row.
  const key = exact
  const have = new Set(existing.map((e) => key(e.firstName, e.lastName)))
  const archivedExact = new Set(archived.map((e) => exact(e.firstName, e.lastName)))
  const activeRoles = existing.map((e) => e.role)
  const missing = seeds.filter((s) => !have.has(key(s.firstName, s.lastName)))
  const blocked = missing.filter((s) => archivedExact.has(exact(s.firstName, s.lastName)))
  if (blocked.length) {
    // Restoring an archived HEAD/SPOUSE while another active member holds that role would leave two.
    // Also two blocked archived holders of the same role: restoring both would leave two.
    const roleOf = (s: PersonSeed) => archived.find((a) => exact(a.firstName, a.lastName) === exact(s.firstName, s.lastName))?.role
    const blockedRoleCount = (role: string) => blocked.filter((s) => roleOf(s) === role).length
    const conflicts = blocked.filter((s) => {
      const role = roleOf(s)
      return (role === "HEAD" || role === "SPOUSE") && (activeRoles.includes(role) || blockedRoleCount(role) > 1)
    })
    throw new ArchivedMemberNameError(blocked.map((s) => `${s.firstName} ${s.lastName}`), conflicts.map((s) => `${s.firstName} ${s.lastName}`))
  }
  if (missing.length)
    await tx.person.createMany({
      data: missing.map((s) => personCreateData(familyId, { ...s, role: resolveMergedRole(s.role, activeRoles) })) as never,
    })
}

// Create a new family for a "create" approval, encrypting fields exactly as
// person.ts does, then batch-insert the seeded members.
async function createApprovedFamily(
  tx: Pick<Prisma.TransactionClient, "family" | "person">,
  p: MembershipPayload,
  seeds: PersonSeed[],
  marriageDate: Date | null,
  dues: Prisma.Decimal | null,
  notes: string,
): Promise<number> {
  const name = await uniqueFamilyName(tx as never, deriveFamilyName(p), seeds[0].firstName)
  const famData: Record<string, unknown> = {
    name, address: p.personal.address, suburb: p.personal.suburb, state: p.personal.state, postcode: p.personal.postcode,
    marriageDate, monthlyDues: dues, intakeNotes: notes || null,
    // Approval date is the membership start (AUD-9-17).
    joinedDate: sydneyToday(),
  }
  encryptFamilyFields(famData as never)
  const fam = await tx.family.create({ data: famData as never })
  // Batch the family-member inserts into one round trip. No mirror
  // row / generated-id dependency, so createMany is safe.
  await tx.person.createMany({ data: seeds.map((s) => personCreateData(fam.id, s)) as never })
  return fam.id
}

// Merge the applicant's household into an existing active family.
async function mergeApprovedFamily(
  tx: Pick<Prisma.TransactionClient, "family" | "person" | "$queryRaw">,
  familyId: number,
  p: MembershipPayload,
  seeds: PersonSeed[],
  marriageDate: Date | null,
  dues: Prisma.Decimal | null,
  notes: string,
): Promise<void> {
  // Row lock first: buildFamilyPatch appends to the existing notes read below, so two
  // concurrent merge approvals into one family must serialise or one loses its intake notes.
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  await tx.$queryRaw`SELECT id FROM "Family" WHERE id = ${familyId} FOR UPDATE` // nosemgrep: crm-no-raw-sql
  const fam = await tx.family.findUnique({ where: { id: familyId } })
  if (!fam) throw new Error("Target family not found")
  // Merging into a soft-archived family would attach active members to a
  // deleted family and mutate its contact info.
  if (fam.archivedAt) throw new ArchivedFamilyError()

  const patch = buildFamilyPatch(fam, p, marriageDate, dues, notes)
  await tx.family.update({ where: { id: familyId }, data: patch })
  await insertMissingMembers(tx, familyId, seeds)
}

// Runs inside prisma.$transaction: atomically claims the pending application,
// creates or merges the family + members, and links it back. Throws
// AlreadyReviewedError / ArchivedFamilyError to abort the transaction with a
// clean, caller-mapped error.
type ApprovalInput = {
  p: MembershipPayload
  seeds: PersonSeed[]
  marriageDate: Date | null
  dues: Prisma.Decimal | null
  notes: string
}

async function runApprovalTransaction(
  tx: Prisma.TransactionClient,
  id: number,
  reviewerId: number,
  opts: { mode: "create" } | { mode: "merge"; familyId: number },
  input: ApprovalInput,
): Promise<number> {
  const { p, seeds, marriageDate, dues, notes } = input
  // Atomically claim PENDING→APPROVED before creating the family/members. The
  // status read in approveMembershipApplication is outside the transaction,
  // so two concurrent approvals could both pass it and each create a family +
  // members. The guarded updateMany matches 0 rows for the loser, which
  // aborts it before any writes. linkedFamilyId is set below once the family
  // id is known, in the same transaction.
  const claimed = await tx.membershipApplication.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "APPROVED", reviewedById: reviewerId, reviewedAt: new Date() },
  })
  if (claimed.count === 0) throw new AlreadyReviewedError()

  let familyId: number
  if (opts.mode === "create") {
    familyId = await createApprovedFamily(tx, p, seeds, marriageDate, dues, notes)
  } else {
    familyId = opts.familyId
    await mergeApprovedFamily(tx, familyId, p, seeds, marriageDate, dues, notes)
  }

  // Status/reviewer already set by the atomic claim above; link the family.
  await tx.membershipApplication.update({ where: { id }, data: { linkedFamilyId: familyId } })
  // Audit row commits with the approval; an audit failure rolls the whole approval back.
  await logAuditGuardedTx(tx, reviewerId, "MEMBERSHIP_APPROVED", "MembershipApplication", id, { mode: opts.mode, familyId })
  return familyId
}

// Maps a rejected approval transaction to a caller-facing result, or null to
// signal the retry-once-on-P2002 loop should try again.
function approvalErrorResult(e: unknown, attempt: number): ActionResultWithSuccess | null {
  if (e instanceof AlreadyReviewedError) return { error: "This application has already been reviewed." }
  const audited = auditTxErrorResult(e, "approveMembershipApplication", "Another change was in progress. Please try again.")
  if (audited) return audited
  if (e instanceof ArchivedFamilyError) return { error: "That family is archived — restore it before merging, or create a new family." }
  if (e instanceof ArchivedMemberNameError) {
    const verb = e.names.length === 1 ? "is" : "are"
    if (e.roleConflicts.length) {
      return { error: `${e.names.join(", ")} ${verb} archived in that family, and restoring ${e.roleConflicts.join(", ")} would duplicate a Head or Spouse role. Change the active member's role first, or create a new family.` }
    }
    return { error: `${e.names.join(", ")} ${verb} archived in that family. Restore them first, or create a new family.` }
  }
  if (isP2002(e) && attempt === 0) return null
  logger.error("approveMembershipApplication failed", { message: e instanceof Error ? e.message : "unknown" })
  return { error: "Another approval just used the same family — please try again." }
}

/**
 * Approve a pending membership application by creating a family or merging into one. canEdit; Membership forms must be on.
 * @param id application id
 * @param opts `create`, or `merge` into an existing family (id must be a valid Postgres int)
 */
export async function approveMembershipApplication(
  id: number,
  opts: { mode: "create" } | { mode: "merge"; familyId: number },
): Promise<ActionResultWithSuccess | { success: string; familyId: number }> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const { actor: reviewerId } = gate
  const off = await featureGuard("memberships")
  if (off) return off
  // Allow-list the mode: it is copied into the audit record (AUD-5-57).
  if (opts?.mode !== "create" && opts?.mode !== "merge") return { error: "Invalid approval mode" }
  if (opts.mode === "merge" && !isValidPgId(opts.familyId)) return { error: "Invalid family" }

  const app = await prisma.membershipApplication.findUnique({ where: { id } })
  if (!app) return { error: "Application not found" }
  if (app.status === "APPROVED" && app.linkedFamilyId) return { success: "Already approved", familyId: app.linkedFamilyId }
  // A rejected (or otherwise non-pending) application must not be approvable —
  // approving it would overwrite the review state and create orphan records.
  if (app.status !== "PENDING") return { error: "This application has already been reviewed." }

  const p = readPayload(app.payload as string)
  const notes = buildNotesBlock(p, await getMembershipSettings())
  // Recorded even while Subscription dues is off, on purpose: the public form
  // still collects the amount, and turning the feature off keeps data (it is
  // hidden, not erased), so switching dues back on shows what was agreed.
  const dues = app.monthlyDues ?? null
  const seeds = personSeeds(p)
  // AUD-5-11: Person is unique on (family, first, last name), so two people with the
  // same name could never be inserted; say so instead of blaming another approval.
  // Exact match, like the DB constraint: a lowercased key would reject names the DB accepts.
  const seen = new Set<string>()
  for (const s of seeds) {
    const k = JSON.stringify([s.firstName, s.lastName])
    if (seen.has(k)) return { error: `Duplicate member name "${s.firstName} ${s.lastName}" in this application. Two people in one family cannot share a name; reject it and ask the applicant to resubmit.` }
    seen.add(k)
  }
  const marriageDate = p.spouse?.dateOfMarriage ? new Date(p.spouse.dateOfMarriage) : null

  // Two admins approving concurrently can both pass uniqueFamilyName's
  // check-then-act read before either commits, then race on Family.name's
  // unique constraint — retry once on P2002 (pattern from dgrReceipt.ts) rather
  // than surfacing an unhandled 500.
  let familyId: number
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      familyId = await prisma.$transaction((tx) =>
        runApprovalTransaction(tx, id, reviewerId, opts, { p, seeds, marriageDate, dues, notes })
      )
      break
    } catch (e) {
      const result = approvalErrorResult(e, attempt)
      if (result) return result
    }
  }

  revalidatePath("/memberships")
  revalidatePath("/families")
  return { success: "Application approved", familyId: familyId! }
}

/** Reject a membership application. Editors only. */
export async function rejectMembershipApplication(id: number, note?: string): Promise<ActionResultWithSuccess> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const { actor: reviewerId } = gate
  const off = await featureGuard("memberships")
  if (off) return off

  const app = await prisma.membershipApplication.findUnique({ where: { id } })
  if (!app) return { error: "Application not found" }
  // Only a pending application can be rejected — rejecting an already-approved
  // one would strand the family/members it created.
  if (app.status !== "PENDING") return { error: "This application has already been reviewed." }

  // Trim + cap the caller-supplied note, matching the family-update review path
  //: whitespace-only → null, oversized → truncated to 1000 chars.
  const reviewNote = note?.trim().slice(0, 1000) || null
  // Guarded updateMany so a concurrent approve/reject can't overwrite each
  // other — matches 0 rows if the status already changed.
  let rejected: { count: number }
  try {
    // Audit row commits with the rejection (AuditWriteError rolls it back).
    rejected = await prisma.$transaction(async (tx) => {
      const res = await tx.membershipApplication.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "REJECTED", reviewNote: reviewNote ? encrypt(reviewNote) : null, reviewedById: reviewerId, reviewedAt: new Date() },
      })
      if (res.count > 0) await logAuditGuardedTx(tx, reviewerId, "MEMBERSHIP_REJECTED", "MembershipApplication", id, { hasNote: reviewNote !== null })
      return res
    })
  } catch (e) {
    const audited = auditTxErrorResult(e, "rejectMembershipApplication", "Another change was in progress. Please try again.")
    if (audited) return audited
    throw e
  }
  if (rejected.count === 0) return { error: "This application has already been reviewed." }
  revalidatePath("/memberships")
  return { success: "Application rejected" }
}
