"use server"

import { actorId } from "@/lib/actor"
import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { canManageClearances } from "@/lib/roleGuard"
import { logAuditManyTx, logAuditTx } from "@/lib/audit"
import { encrypt, encryptBytes, safeDecrypt } from "@/lib/crypto"
import { DECRYPTION_ERROR_PLACEHOLDER as DECRYPTION_ERROR } from "@/lib/cryptoCore"
import { CUID_ID_RE, isP2002, isP2034, isRealCalendarDate, isValidPgId, parseOptimisticUpdatedAt } from "@/lib/validation"
import { ALLOWED_UPLOAD_TYPES, MAX_UPLOAD_BYTES, sanitizeFilename, sniffContentType } from "@/lib/fileUpload"
import { assertNotDemo } from "@/lib/demoMode"
import { sydneyToday } from "@/lib/dates"
import { ClearanceType } from "@/lib/generated/prisma/enums"
import { BULK_VERIFY_MAX } from "@/lib/clearanceComplianceView"
import { wwccPortalFields } from "@/lib/clearanceCompliance"
import type { ActionResult, ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { requireRoleOnly } from "@/lib/requireRole"

// WWCC / Safe Ministry clearances on a person. Storage mirrors
// TransactionAttachment (transactionAttachment.ts): the file is base64-encoded,
// AES-256-GCM encrypted and stored as UTF-8 bytes in a BYTEA column; number,
// filename and verification note are encrypted strings (encryption.md). One
// current row per person+type; a new upload replaces it and the audit log
// (CLEARANCE_*) is the history. Changing number, expiry or document clears the
// verification so it must be re-verified.

const MAX_NUMBER_LEN = 40
const MAX_NOTE_LEN = 500
const CLEARANCE_TYPES = new Set<string>(Object.values(ClearanceType))

/** `YYYY-MM-DD` -> Date at UTC midnight (the app's date-only storage convention). */
function ymdToDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`)
}

/** Date -> `YYYY-MM-DD` (UTC), or null. */
function dateToYmd(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 10) : null
}

const STALE_ERROR = "This clearance changed. Refresh and try again."

// Every write re-checks the archived-person boundary in its own predicate, so an
// archiveFamily that commits after an action's pre-read can't be overtaken.
const LIVE_PERSON = { person: { archivedAt: null } } as const

/**
 * Parse the `updatedAt` ISO string the client last saw. Null when missing or
 * malformed (callers treat that as stale — these actions never write unguarded).
 * @param seen ISO timestamp from the client
 */
function parseSeenUpdatedAt(seen: unknown): Date | null {
  if (typeof seen !== "string" || !seen || Number.isNaN(Date.parse(seen))) return null
  return new Date(seen)
}

/**
 * Load the minimal row the verify/unverify/delete actions need. Null when the id
 * is malformed, the row does not exist, or its person is archived — archived
 * people are treated as not found, matching upsertClearance (callers answer "Not found").
 */
async function loadClearance(clearanceId: string) {
  if (typeof clearanceId !== "string" || !CUID_ID_RE.test(clearanceId)) return null
  const row = await prisma.personClearance.findUnique({
    where: { id: clearanceId },
    select: { id: true, personId: true, type: true, number: true, expiresAt: true, updatedAt: true, person: { select: { archivedAt: true, dateOfBirth: true } } },
  })
  if (!row || row.person.archivedAt) return null
  return row
}

/**
 * Create or replace a person's clearance of `type`. Form fields: `number`
 * (optional), `expiresAt` (`yyyy-mm-dd`, optional), `document` (File, optional;
 * omitted on an edit keeps the stored document). Any change to number, expiry or
 * document clears verification. An unchanged resubmit is a no-op. An edit may
 * carry the hidden `updatedAt` the form loaded with; a mismatch is rejected.
 * @param personId Person.id
 * @param type WWCC or SAFE_MINISTRY
 * @param formData submitted form
 */
export async function upsertClearance(
  personId: number,
  type: ClearanceType,
  formData: FormData,
): Promise<ActionResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canManageClearances)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("clearances")
  if (off) return off
  if (!isValidPgId(personId) || !CLEARANCE_TYPES.has(type)) return { error: "Not found" }

  const numberRaw = String(formData.get("number") ?? "").trim()
  if (numberRaw.length > MAX_NUMBER_LEN) return { error: `Number must be ${MAX_NUMBER_LEN} characters or fewer.` }
  const number = numberRaw ? (type === ClearanceType.WWCC ? numberRaw.toUpperCase() : numberRaw) : null

  const expiryRaw = String(formData.get("expiresAt") ?? "").trim()
  if (expiryRaw && !isRealCalendarDate(expiryRaw)) return { error: "Enter a valid expiry date." }
  const expiresAt = expiryRaw ? ymdToDate(expiryRaw) : null

  // Validate the file BEFORE any DB read; size is checked before arrayBuffer()
  // so an oversized upload is never buffered (OOM DoS — security.md).
  const rawFile = formData.get("document")
  const file = rawFile instanceof File && rawFile.size > 0 ? rawFile : null
  let upload: { bytes: Buffer; contentType: string; name: string } | null = null
  if (file) {
    if (!ALLOWED_UPLOAD_TYPES.has(file.type)) return { error: "Document must be a JPEG, PNG or PDF." }
    if (file.size > MAX_UPLOAD_BYTES) return { error: "Document must be 4 MB or smaller." }
    const bytes = Buffer.from(await file.arrayBuffer())
    const sniffed = sniffContentType(bytes)
    // The sniffed type must match the declared one; it — not the client value —
    // is what we persist and later serve.
    if (!sniffed || sniffed !== file.type) return { error: "That file's contents don't match a JPEG, PNG or PDF." }
    upload = { bytes, contentType: sniffed, name: sanitizeFilename(file.name) }
  }

  const person = await prisma.person.findUnique({ where: { id: personId }, select: { id: true, archivedAt: true } })
  if (!person || person.archivedAt) return { error: "Not found" }

  const existing = await prisma.personClearance.findUnique({
    where: { personId_type: { personId, type } },
    select: { id: true, number: true, expiresAt: true, verifiedAt: true, updatedAt: true, documentType: true },
  })
  // A clearance must keep some evidence: an edit that clears the last number /
  // expiry of a document-less row would leave an empty row that reads as
  // Unverified (and could be Verified) instead of Missing.
  const keepsDocument = existing?.documentType != null
  if (!number && !expiresAt && !upload && !keepsDocument) {
    return { error: "Enter an expiry date, number or document." }
  }

  const docData = upload
    ? {
        document: encryptBytes(upload.bytes),
        documentName: encrypt(upload.name),
        documentType: upload.contentType,
        documentSize: upload.bytes.length,
      }
    : {}
  const actor = actorId(session)
  // Optimistic concurrency (event.ts pattern): the edit form round-trips the
  // row's updatedAt and the Add form sends none. A seen value with no row means
  // it was removed since the page loaded; a row with no seen value means it was
  // added since. Both are stale — never recreate or overwrite from old data.
  const seenAt = parseOptimisticUpdatedAt(formData)
  if (existing ? !seenAt : seenAt) return { error: STALE_ERROR }
  if (existing && seenAt && seenAt.getTime() !== existing.updatedAt.getTime()) return { error: STALE_ERROR }

  if (!existing) {
    try {
      // FOR SHARE on the person row blocks a concurrent archive (its UPDATE needs
      // the row lock) until the create commits, and fails if it already has.
      const created = await prisma.$transaction(async (tx) => {
        const live = await tx.$queryRaw<{ id: number }[]>`
          SELECT id FROM "Person" WHERE id = ${personId} AND "archivedAt" IS NULL FOR SHARE`
        if (live.length === 0) return false
        await tx.personClearance.create({
          data: {
            personId,
            type,
            number: number ? encrypt(number) : null,
            expiresAt,
            ...docData,
            createdById: actor,
          },
        })
        // Same transaction: a failed audit write rolls the create back.
        await logAuditTx(tx, actor, "CLEARANCE_ADDED", "Person", personId, { type, documentReplaced: upload !== null })
        return true
      })
      if (!created) return { error: "Not found" }
    } catch (e) {
      if (isP2002(e)) return { error: "This clearance was just added by someone else. Refresh and try again." }
      throw e
    }
    revalidatePath(`/people/${personId}`)
    return
  }

  const previousNumber = existing.number ? safeDecrypt(existing.number) : null
  // An undecryptable number (rotated-away key, corrupt ciphertext) is rendered
  // as the safeDecrypt placeholder and round-trips through the form; saving it
  // would overwrite recoverable ciphertext. Only an explicitly entered number
  // (or clearing it) may replace it.
  if (previousNumber === DECRYPTION_ERROR && number?.toLowerCase() === DECRYPTION_ERROR) {
    return { error: "The stored number can't be read. Re-enter it, or ask an administrator to check the encryption keys." }
  }
  const changed =
    upload !== null || previousNumber !== number || dateToYmd(existing.expiresAt) !== dateToYmd(expiresAt)
  if (!changed) return

  // The seen timestamp is part of the write predicate, so an edit or verify
  // committed between the read above and this write still makes it stale.
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.personClearance.updateMany({
      where: { id: existing.id, updatedAt: seenAt as Date, ...LIVE_PERSON },
      data: {
        number: number ? encrypt(number) : null,
        expiresAt,
        ...docData,
        verifiedAt: null,
        verifiedById: null,
        verificationNote: null,
      },
    })
    if (result.count === 0) return false
    await logAuditTx(tx, actor, "CLEARANCE_UPDATED", "Person", personId, {
      type,
      documentReplaced: upload !== null,
      verificationCleared: existing.verifiedAt !== null,
    })
    return true
  })
  if (!updated) return { error: STALE_ERROR }
  revalidatePath(`/people/${personId}`)
}

/**
 * Mark a clearance Verified by the acting user, with an optional note (e.g.
 * "Checked on OCG portal"). The write is guarded on `seenUpdatedAt` — the
 * `updatedAt` the user saw when the page loaded — so verifying a row that was
 * edited since fails instead of vouching for new content. Refuses an expired
 * clearance, or a WWCC with no number or date of birth, as bulk verify does
 * (expiry is also re-checked in the write).
 * @param clearanceId PersonClearance.id
 * @param seenUpdatedAt ISO `updatedAt` of the row as rendered (required)
 * @param note optional free text, max 500 chars, stored encrypted
 */
export async function verifyClearance(
  clearanceId: string,
  seenUpdatedAt: string,
  note?: string,
): Promise<ActionResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canManageClearances)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("clearances")
  if (off) return off

  const trimmed = (note ?? "").trim()
  if (trimmed.length > MAX_NOTE_LEN) return { error: `Note must be ${MAX_NOTE_LEN} characters or fewer.` }

  const seenAt = parseSeenUpdatedAt(seenUpdatedAt)
  if (!seenAt) return { error: STALE_ERROR }

  const row = await loadClearance(clearanceId)
  if (!row) return { error: "Not found" }
  // Same refusals as bulk verify (AUD-5-38): an expired record, or a WWCC with no number, cannot be vouched for.
  const today = sydneyToday()
  if (row.expiresAt && row.expiresAt < today) return { error: "This clearance has expired. Record the renewal instead." }
  if (row.type === ClearanceType.WWCC) {
    const { number: wwcNumber, dobDmy } = wwccPortalFields(row)
    if (!wwcNumber) return { error: "Add the WWC number before verifying." }
    if (!dobDmy) return { error: "Add the date of birth before verifying." }
  }

  const actor = actorId(session)
  const verified = await prisma.$transaction(async (tx) => {
    const result = await tx.personClearance.updateMany({
      // Expiry re-applied in the write so a page loaded before Sydney midnight cannot verify a lapsed record.
      where: { id: row.id, updatedAt: seenAt, ...LIVE_PERSON, OR: [{ expiresAt: null }, { expiresAt: { gte: today } }] },
      data: {
        verifiedAt: new Date(),
        verifiedById: actor,
        verificationNote: trimmed ? encrypt(trimmed) : null,
      },
    })
    if (result.count === 0) return false
    await logAuditTx(tx, actor, "CLEARANCE_VERIFIED", "Person", row.personId, {
      type: row.type,
      clearanceId: row.id,
      hasNote: trimmed.length > 0,
    })
    return true
  })
  if (!verified) return { error: STALE_ERROR }
  revalidatePath(`/people/${row.personId}`)
}

/**
 * Remove a clearance's verification (back to Unverified). Guarded on
 * `seenUpdatedAt` like verifyClearance so a stale page can't clobber a newer state.
 * @param clearanceId PersonClearance.id
 * @param seenUpdatedAt ISO `updatedAt` of the row as rendered (required)
 */
export async function unverifyClearance(clearanceId: string, seenUpdatedAt: string): Promise<ActionResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canManageClearances)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("clearances")
  if (off) return off

  const seenAt = parseSeenUpdatedAt(seenUpdatedAt)
  if (!seenAt) return { error: STALE_ERROR }

  const row = await loadClearance(clearanceId)
  if (!row) return { error: "Not found" }

  const unverified = await prisma.$transaction(async (tx) => {
    const result = await tx.personClearance.updateMany({
      where: { id: row.id, updatedAt: seenAt, ...LIVE_PERSON },
      data: { verifiedAt: null, verifiedById: null, verificationNote: null },
    })
    if (result.count === 0) return false
    await logAuditTx(tx, actorId(session), "CLEARANCE_UNVERIFIED", "Person", row.personId, {
      type: row.type,
      clearanceId: row.id,
    })
    return true
  })
  if (!unverified) return { error: STALE_ERROR }
  revalidatePath(`/people/${row.personId}`)
}

/**
 * Permanently delete a clearance row (document included). Guarded on
 * `seenUpdatedAt` like unverifyClearance, so a stale page's Remove can't delete
 * a row that was edited or verified since. The audit trail keeps the fact that
 * it existed.
 * @param clearanceId PersonClearance.id
 * @param seenUpdatedAt ISO `updatedAt` of the row as rendered (required)
 */
export async function deleteClearance(clearanceId: string, seenUpdatedAt: string): Promise<ActionResult> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canManageClearances)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("clearances")
  if (off) return off

  const seenAt = parseSeenUpdatedAt(seenUpdatedAt)
  if (!seenAt) return { error: STALE_ERROR }

  const row = await loadClearance(clearanceId)
  if (!row) return { error: "Not found" }

  const removed = await prisma.$transaction(async (tx) => {
    const result = await tx.personClearance.deleteMany({ where: { id: row.id, updatedAt: seenAt, ...LIVE_PERSON } })
    if (result.count === 0) return false
    await logAuditTx(tx, actorId(session), "CLEARANCE_REMOVED", "Person", row.personId, {
      type: row.type,
      clearanceId: row.id,
    })
    return true
  })
  if (!removed) return { error: STALE_ERROR }
  revalidatePath(`/people/${row.personId}`)
}

// Not exported: a "use server" module may only export async functions.

/** Thrown inside the bulk-verify transaction to roll it back when any row went stale. */
class StaleBatchError extends Error {}

/**
 * Marks many clearances verified in one step (the "Mark verified" button on the
 * WWCC batch helper). One optional note (for example the portal's status text)
 * is stored on every row. WWCC rows only. All-or-nothing: if any id is missing,
 * archived, not a WWCC, expired, missing its number or the person's DOB, or
 * was verified/archived since the page loaded, nothing is written. Each item carries the clearance and person `updatedAt` the admin saw; the update is
 * conditioned on both and on `verifiedAt: null` inside a transaction, so it can
 * never vouch for a number/expiry or DOB edited since, nor overwrite another verification.
 * Verification time and actor are recorded; one CLEARANCE_VERIFIED audit entry
 * is written per clearance actually updated, in the same transaction.
 * @param items PersonClearance.id + ISO clearance and person `updatedAt` as rendered (max 200)
 * @param note optional free text, max 500 chars, stored encrypted
 */
export async function verifyClearancesBulk(
  items: { id: string; seenUpdatedAt: string; seenPersonUpdatedAt: string }[],
  note?: string,
): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canManageClearances)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("clearances")
  if (off) return off

  if (!Array.isArray(items) || items.length === 0) return { error: "Select at least one clearance" }
  if (items.length > BULK_VERIFY_MAX) return { error: `Select at most ${BULK_VERIFY_MAX} clearances at a time` }
  const seenById = new Map<string, { at: Date; personAt: Date }>()
  for (const item of items) {
    const id = item?.id
    if (typeof id !== "string" || !CUID_ID_RE.test(id)) return { error: "Invalid selection" }
    const at = parseSeenUpdatedAt(item.seenUpdatedAt)
    const personAt = parseSeenUpdatedAt(item.seenPersonUpdatedAt)
    if (!at || !personAt) return { error: STALE_ERROR }
    seenById.set(id, { at, personAt })
  }
  const cleanNote = typeof note === "string" ? note.trim() : ""
  if (cleanNote.length > MAX_NOTE_LEN) return { error: `Note is too long (max ${MAX_NOTE_LEN} characters)` }

  const unique = [...seenById.keys()]
  const found = await prisma.personClearance.findMany({
    where: { id: { in: unique }, person: { archivedAt: null } },
    select: { id: true, personId: true, type: true, number: true, expiresAt: true, person: { select: { dateOfBirth: true } } },
  })
  if (found.length !== unique.length) return { error: "Some selected clearances no longer exist" }
  if (found.some((c) => c.type !== "WWCC")) return { error: "Only WWCC clearances can be verified in bulk" }
  // Refuse every row the batch page disables: the same decrypt + date checks.
  const fields = found.map((c) => wwccPortalFields(c))
  const noNumber = fields.filter((f) => !f.number)
  if (noNumber.length > 0) {
    return { error: `${noNumber.length} selected WWCC record(s) have no WWC number — add it before verifying` }
  }
  const noDob = fields.filter((f) => !f.dobDmy)
  if (noDob.length > 0) {
    return { error: `${noDob.length} selected WWCC record(s) have no date of birth — add it before verifying` }
  }
  // Same non-expired rule as the batch loader; re-applied in the update so a
  // page loaded before Sydney midnight cannot verify a WWCC that expired since.
  const today = sydneyToday()
  const expired = found.filter((c) => c.expiresAt && c.expiresAt < today)
  if (expired.length > 0) {
    return { error: `${expired.length} selected WWCC record(s) have expired — record the renewal instead` }
  }
  const notExpired = { OR: [{ expiresAt: null }, { expiresAt: { gte: today } }] }

  const actor = actorId(session)
  let count: number
  try {
    const personIds = [...new Set(found.map((c) => c.personId))]
    count = await prisma.$transaction(async (tx) => {
      // Lock the people first: a DOB edit (UPDATE on Person) then either
      // committed before this lock — and the next statement's fresh snapshot
      // sees its new updatedAt, so the guard below fails — or waits until we
      // commit. Without it the relation predicate could pass on a DOB edit
      // committing mid-statement. ORDER BY id: archiveFamily locks members in
      // the same order, so the two can't deadlock on opposite lock orders.
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      await tx.$queryRaw`SELECT id FROM "Person" WHERE id = ANY(${personIds}::int[]) ORDER BY id FOR SHARE`
      const res = await tx.personClearance.updateMany({
        where: {
          OR: unique.map((id) => {
            const seen = seenById.get(id) as { at: Date; personAt: Date }
            return { id, updatedAt: seen.at, person: { updatedAt: seen.personAt } }
          }),
          AND: [notExpired],
          verifiedAt: null,
          type: "WWCC",
          ...LIVE_PERSON,
        },
        data: { verifiedAt: new Date(), verifiedById: actor, verificationNote: cleanNote ? encrypt(cleanNote) : null },
      })
      if (res.count !== unique.length) throw new StaleBatchError()
      // One row per clearance, in the same transaction as the update.
      await logAuditManyTx(
        tx,
        found.map((c) => ({
          userId: actor,
          action: "CLEARANCE_VERIFIED",
          resourceType: "Person",
          resourceId: c.personId,
          metadata: { clearanceId: c.id, type: c.type, bulk: true, hasNote: cleanNote !== "" },
        })),
      )
      return res.count
    })
  } catch (e) {
    if (e instanceof StaleBatchError) return { error: STALE_ERROR }
    // A deadlock/write conflict with a concurrent person write: nothing was
    // committed, so the same "refresh and try again" outcome applies.
    if (isP2034(e)) return { error: STALE_ERROR }
    throw e
  }
  revalidatePath("/people/clearances")
  for (const personId of new Set(found.map((c) => c.personId))) revalidatePath(`/people/${personId}`)
  return { success: `Marked ${count} clearance(s) verified` }
}
