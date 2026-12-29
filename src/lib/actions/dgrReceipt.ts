"use server"

import { z } from "zod"
import { requireRole, requireRoleOnly } from "@/lib/requireRole"
import { prisma } from "@/lib/prisma"
import type { DgrReceiptStatus } from "@/lib/generated/prisma/enums"
import { logger } from "@/lib/logger"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, auditTxErrorResult, AuditWriteError, auditWriteFailedResult } from "@/lib/auditGuard"
import { encrypt, safeDecrypt, encryptBytes, decryptBytes } from "@/lib/crypto"
import { sydneyToday } from "@/lib/dates"
import { canAccessAccounting, canViewAccounting } from "@/lib/roleGuard"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import {
  fyLabel,
  fyRange,
  formatReceiptNo,
  buildDgrPdfModel,
  toIssuerSnapshot,
  parseIssuerSnapshot,
  type DgrLine,
  DGR_STATUS,
  isDgrPossiblyDelivered,
  isDgrReceiptEditable,
  isDgrReceiptDeletable,
  DGR_BULK_SEND_CAP,
} from "@/lib/dgr"
import { renderDgrReceiptPdf } from "@/lib/pdf/DgrReceiptPdf"
import { sendDgrReceiptEmail, isAmbiguousDeliveryError } from "@/lib/email"
import { getChurchSettingsForReceipt, type ChurchSettings } from "@/lib/churchSettings"
import { getReceiptSettings } from "@/lib/receiptSettings"
import { sumCents, centsToNumber, formatLongDate } from "@/lib/formatting"
import { isValidEmail, MIN_YEAR, MAX_YEAR, isP2002, isTwoDecimalMoney, isValidPgId, isRealCalendarDate } from "@/lib/validation"
import { featureGuard } from "@/lib/featureFlags"
import { serializableWrite } from "@/lib/serializableWrite"
import { guardedAction } from "@/lib/guardedAction"

const LIST_PATH = "/accounting/dgr-receipts"

// Bound the "All years" query so an absent/invalid `?fy` param can't trigger an
// unbounded full-table load. Ordered newest-first, so the cap drops only
// the oldest receipts — DgrReceipt grows ~1 row/donor/FY, so this is never hit in
// practice but keeps the query bounded by construction.
const LIST_ALL_YEARS_CAP = 1000
// A single financial year is naturally small; this ceiling only bounds a runaway query, far above real use.
const LIST_ONE_YEAR_CAP = 10000

const DUP_RACE_ERROR = "Another receipt was being saved at the same moment. Refresh the list to check whether this donor already has one for the year, then try again."
const EDIT_RACE_ERROR = "This receipt is being sent or was sent"

const LineSchema = z.object({
  // Format AND real-calendar-date check: the regex alone lets 2025-02-30 through,
  // which normalises to 2 Mar and is then printed verbatim on the tax receipt
  // while silently sliding into a different month/FY.
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Line date must be YYYY-MM-DD")
    .refine(isRealCalendarDate, "Line date is not a real calendar date"),
  amount: z
    .number()
    .positive("Amount must be positive")
    .max(1_000_000, "Must be 1,000,000 or less")
    // Reject sub-cent precision — every other money field in the
    // codebase is restricted to 2 decimal places (MONEY_DECIMAL_RE).
    .refine(isTwoDecimalMoney, "Amount must have at most 2 decimal places"),
  method: z.string().min(1).max(50, "Must be 50 characters or fewer"),
})

const FormSchema = z.object({
  personId: z.coerce.number().int().positive(),
  donorEmail: z.string().refine(isValidEmail, "Invalid email address"),
  fyEndYear: z.coerce.number().int().min(MIN_YEAR).max(MAX_YEAR, `Must be ${MAX_YEAR} or less`),
})

type ParsedForm = {
  personId: number
  donorEmail: string
  fyEndYear: number
  lines: DgrLine[]
  totalAmount: string
}

/** Parse + validate the shared receipt form. Returns an error string on failure. */
function parseForm(formData: FormData): { data: ParsedForm } | { error: string } {
  const base = FormSchema.safeParse({
    personId: formData.get("personId"),
    donorEmail: formData.get("donorEmail"),
    fyEndYear: formData.get("fyEndYear"),
  })
  if (!base.success) return { error: base.error.issues[0].message }

  let rawLines: unknown
  try {
    const linesField = formData.get("lines")
    rawLines = JSON.parse(typeof linesField === "string" ? linesField : "")
  } catch {
    return { error: "Donation lines are invalid." }
  }
  const lines = z.array(LineSchema).min(1, "Add at least one donation line").max(500, "Must have 500 entries or fewer").safeParse(rawLines)
  if (!lines.success) return { error: lines.error.issues[0].message }

  // Every donation line must fall inside the receipt's financial year — the
  // PDF asserts "gifts received between 1 July … and 30 June …", so a line in
  // another FY produces a false ATO deductible-gift receipt. LineSchema
  // only checks the YYYY-MM-DD *format*; range is enforced here against
  // fyRange (both bounds UTC date-only, so a Jul-1 / Jun-30 gift is inclusive).
  const { from, to } = fyRange(base.data.fyEndYear)
  const outOfRange = lines.data.find((l) => {
    const d = new Date(`${l.date}T00:00:00.000Z`)
    return d < from || d > to
  })
  if (outOfRange)
    return {
      error: `Donation date ${outOfRange.date} is outside the receipt's financial year (${formatLongDate(from)} – ${formatLongDate(to)}).`,
    }

  // Sum in integer cents — never float `+` on money — so accumulated
  // IEEE-754 drift across up to 500 lines can't cross a rounding boundary.
  const totalAmount = centsToNumber(sumCents(lines.data.map((l) => l.amount))).toFixed(2)
  return {
    data: {
      personId: base.data.personId,
      donorEmail: base.data.donorEmail,
      fyEndYear: base.data.fyEndYear,
      lines: lines.data,
      totalAmount,
    },
  }
}

/** Create a DGR receipt. ADMIN/PASTOR only. */
export async function createDgrReceipt(
  _prev: { error: string } | undefined,
  formData: FormData
): Promise<{ error: string } | undefined> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  const uid = gate.actor

  const parsed = parseForm(formData)
  if ("error" in parsed) return parsed
  const { personId, donorEmail, fyEndYear, lines, totalAmount } = parsed.data

  const person = await prisma.person.findUnique({ where: { id: personId } })
  if (!person) return { error: "Selected donor no longer exists." }
  const donorName = `${person.firstName} ${person.lastName}`

  let created: { id: number } | null = null
  const receipt = await getReceiptSettings()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // The duplicate check and the insert run in one Serializable transaction:
      // a double click can no longer pass the check twice and insert two receipts.
      // The losing request gets P2034, and serializableWrite re-runs it against the
      // committed state, where the check finds the winner's row.
      const outcome = await serializableWrite(async (tx): Promise<{ row: { id: number }; rNo: string } | { error: string }> => {
        // One DGR receipt per donor per financial year — there is no supersede/amend
        // concept, so a second row is a double-claim risk. Block it; the
        // secretary edits or deletes the existing DRAFT instead.
        const dup = await tx.dgrReceipt.findFirst({
          where: { personId, fyEndYear },
          select: { receiptNo: true },
        })
        if (dup)
          return {
            error: `A DGR receipt (${dup.receiptNo}) already exists for ${donorName} for the ${fyEndYear} financial year. Edit or delete it instead of creating a duplicate.`,
          }
        const agg = await tx.dgrReceipt.aggregate({ where: { fyEndYear }, _max: { seq: true } })
        const seq = (agg._max.seq ?? 0) + 1
        const rNo = formatReceiptNo(fyEndYear, seq, receipt.numberPrefix)
        const row = await tx.dgrReceipt.create({
          data: {
            receiptNo: rNo,
            fyEndYear,
            seq,
            personId,
            donorName,
            donorEmail: encrypt(donorEmail),
            lines,
            totalAmount,
            status: DGR_STATUS.DRAFT,
            createdById: uid,
          },
        })
        // Audit in the same transaction: a failed audit write rolls the receipt back.
        await logAuditGuardedTx(tx, uid, "DGR_RECEIPT_CREATED", "DgrReceipt", row.id, { receiptNo: rNo, fyEndYear, personId })
        return { row, rNo }
      }, { error: DUP_RACE_ERROR })
      if ("error" in outcome) return { error: outcome.error }
      created = outcome.row
      break
    } catch (e) {
      if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "createDgrReceipt")
      if (isP2002(e) && attempt === 0) continue
      logger.error("createDgrReceipt failed", { message: e instanceof Error ? e.message : "unknown" })
      return { error: "Could not create the receipt. Please try again." }
    }
  }
  if (!created) return { error: "Could not create the receipt. Please try again." }

  revalidatePath(LIST_PATH)
  redirect(LIST_PATH)
}

const SAVE_BUSY = "Could not save the receipt. Please try again."

/** Update a DGR receipt. ADMIN/PASTOR only. */
export async function updateDgrReceipt(
  id: number,
  _prev: { error: string } | undefined,
  formData: FormData
): Promise<{ error: string } | undefined> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }
  const uid = gate.actor

  const existing = await prisma.dgrReceipt.findUnique({ where: { id } })
  if (!existing) return { error: "Receipt not found." }
  // A SENT receipt is a legal document already delivered — frozen, and so is an
  // UNKNOWN one (may have been delivered). FAILED (definite failure) never reached
  // the donor. A SENDING row is never editable: a live send must not be reset to
  // DRAFT under it, and a stale one (mid-send crash) may have been delivered, so it
  // is resend-only like UNKNOWN.
  if (!isDgrReceiptEditable(existing.status)) {
    if (existing.status === DGR_STATUS.SENDING) {
      return {
        error: isDgrPossiblyDelivered(existing.status, existing.sentAt)
          ? "This receipt may have been delivered and can no longer be edited. Resend it instead."
          : "This receipt is being sent. Try again in a few minutes.",
      }
    }
    if (existing.status === DGR_STATUS.UNKNOWN)
      return { error: "This receipt may have been delivered and can no longer be edited." }
    return { error: "This receipt has been sent and can no longer be edited." }
  }

  const parsed = parseForm(formData)
  if ("error" in parsed) return parsed
  const { personId, donorEmail, fyEndYear, lines, totalAmount } = parsed.data

  // The financial year is immutable on edit — there is no re-year concept.
  // parseForm validated the lines against the SUBMITTED fyEndYear, so a crafted
  // edit submitting a different year would smuggle a next-FY gift into this
  // receipt while it keeps its original year. Reject the mismatch.
  if (fyEndYear !== existing.fyEndYear)
    return { error: "A receipt's financial year cannot be changed. Delete it and create a new one." }

  const person = await prisma.person.findUnique({ where: { id: personId } })
  if (!person) return { error: "Selected donor no longer exists." }
  const donorName = `${person.firstName} ${person.lastName}`

  // Re-pointing the receipt at a different donor must honour the same
  // one-receipt-per-donor-per-FY rule createDgrReceipt enforces —
  // otherwise editing a DRAFT/FAILED onto a donor who already has one for this
  // FY yields two sendable receipts. Exclude this row from the check.
  if (personId !== existing.personId) {
    const dup = await prisma.dgrReceipt.findFirst({
      where: { personId, fyEndYear: existing.fyEndYear, id: { not: id } },
      select: { receiptNo: true },
    })
    if (dup)
      return {
        error: `A DGR receipt (${dup.receiptNo}) already exists for ${donorName} for the ${existing.fyEndYear} financial year.`,
      }
  }

  // Status predicate in the write itself: a send that claimed the row after the
  // read above (DRAFT -> SENDING) makes this match no row, so the edit can't
  // overwrite a receipt in flight or reset a delivered one to DRAFT.
  // Encrypt before the transaction so the row isn't held open for slow work.
  const encryptedEmail = encrypt(donorEmail)
  let raced = false
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.dgrReceipt.updateMany({
        where: { id, status: { in: [DGR_STATUS.DRAFT, DGR_STATUS.FAILED] } },
        // Editing a FAILED receipt clears the failure state so it reads as ready-to-send again.
        data: {
          personId,
          donorName,
          donorEmail: encryptedEmail,
          lines,
          totalAmount,
          status: DGR_STATUS.DRAFT,
          errorMessage: null,
          sentAt: null,
        },
      })
      if (res.count === 0) {
        raced = true
        return
      }
      await logAuditGuardedTx(tx, uid, "DGR_RECEIPT_UPDATED", "DgrReceipt", id, { receiptNo: existing.receiptNo })
    })
  } catch (e) {
    const mapped = auditTxErrorResult(e, "updateDgrReceipt", SAVE_BUSY)
    if (mapped) return mapped
    throw e
  }
  if (raced) return { error: EDIT_RACE_ERROR }
  revalidatePath(LIST_PATH)
  redirect(LIST_PATH)
}

/** Delete a DGR receipt. ADMIN/PASTOR only. */
export async function deleteDgrReceipt(id: number): Promise<{ error: string } | { success: string }> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }
  const uid = gate.actor

  const existing = await prisma.dgrReceipt.findUnique({ where: { id } })
  if (!existing) return { error: "Receipt not found." }
  // Only DRAFT, or FAILED with a definite failure. SENDING and UNKNOWN may have
  // reached the donor: deleting them would free the number for the next receipt
  // and leave the donor holding a document the books no longer have.
  if (!isDgrReceiptDeletable(existing.status)) {
    if (existing.status === DGR_STATUS.SENT) return { error: "A sent receipt cannot be deleted." }
    if (existing.status === DGR_STATUS.SENDING) return { error: "This receipt is being sent and cannot be deleted." }
    return { error: "This receipt may have been delivered and cannot be deleted." }
  }

  // Same predicate in the write, so a send that claimed the row after the read can't be deleted under it.
  let raced = false
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.dgrReceipt.deleteMany({
        where: { id, status: { in: [DGR_STATUS.DRAFT, DGR_STATUS.FAILED] } },
      })
      if (res.count === 0) {
        raced = true
        return
      }
      await logAuditGuardedTx(tx, uid, "DGR_RECEIPT_DELETED", "DgrReceipt", id, { receiptNo: existing.receiptNo })
    })
  } catch (e) {
    const mapped = auditTxErrorResult(e, "deleteDgrReceipt", SAVE_BUSY)
    if (mapped) return mapped
    throw e
  }
  if (raced) return { error: "This receipt is being sent or was sent and cannot be deleted." }
  revalidatePath(LIST_PATH)
  return { success: "Receipt deleted." }
}

const SEND_RACE_ERROR = "This receipt is already being sent or has already been sent."
const SEND_SENT_ERROR = "This receipt has already been sent."
const SEND_NO_SNAPSHOT_ERROR =
  "This receipt was interrupted before its first document was recorded, so it cannot be resent safely. Check with the donor whether it arrived, then contact an administrator to reconcile it."
const SEND_STALE_ERROR = "This receipt was edited while it was being prepared. Review the changes and send it again."

/**
 * Explain why a send's claim matched no row, by re-reading the receipt's current status.
 *
 * @param id Receipt id.
 * @param readStatus Status the send read before building its document.
 * @returns The stale-content error when the status is unchanged or is now DRAFT (an edit after
 *   our read; editing a FAILED row resets it to DRAFT), not-found when the row is gone, the
 *   "already sent" error when it is now SENT, else the "already being sent" error.
 */
async function claimLostError(id: number, readStatus: DgrReceiptStatus): Promise<{ error: string }> {
  const now = await prisma.dgrReceipt.findUnique({ where: { id }, select: { status: true } })
  if (!now) return { error: "Receipt not found." }
  if (now.status === DGR_STATUS.SENT) return { error: SEND_SENT_ERROR }
  // A SENDING row that is still SENDING was re-claimed by another send, not edited.
  if (readStatus === DGR_STATUS.SENDING && now.status === DGR_STATUS.SENDING) return { error: SEND_RACE_ERROR }
  if (now.status === readStatus || now.status === DGR_STATUS.DRAFT) return { error: SEND_STALE_ERROR }
  return { error: SEND_RACE_ERROR }
}

/**
 * Email a DGR receipt to the donor. ADMIN/PASTOR only.
 *
 * @param id Receipt id.
 * @param confirmedEmail Recipient the user saw and confirmed in the send dialog. When given,
 *   the send is rejected if the stored donor email has since changed (edit or stale row),
 *   so the receipt can only go to the address that was confirmed.
 */
export async function sendDgrReceipt(id: number, confirmedEmail?: string | null): Promise<{ error: string } | { success: string }> {
  // Gate here too (the impl repeats it for the bulk path) so the role guard stays visible on the exported action.
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  return sendDgrReceiptImpl(id, confirmedEmail, false)
}

/** Error for a receipt the bulk send skips because staff must check it before any resend. */
const BULK_CHECK_ERROR = "This receipt needs a manual check before it can be resent."

/**
 * Shared send path for {@link sendDgrReceipt} and the bulk send.
 *
 * @param id Receipt id.
 * @param confirmedEmail See {@link sendDgrReceipt}.
 * @param bulkOnly When true only a DRAFT or FAILED receipt is sent; UNKNOWN and stale SENDING rows
 *   (possibly delivered) are refused so a bulk run never resends them without a staff check.
 */
async function sendDgrReceiptImpl(
  id: number,
  confirmedEmail: string | null | undefined,
  bulkOnly: boolean
): Promise<{ error: string } | { success: string }> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }
  const uid = gate.actor

  // Nothing is claimed or emailed yet, so a failed read is a plain "not sent", never "check before resending".
  let row: Awaited<ReturnType<typeof prisma.dgrReceipt.findUnique>>
  try {
    row = await prisma.dgrReceipt.findUnique({ where: { id } })
  } catch {
    logger.error("sendDgrReceipt could not read receipt", { id })
    return { error: "Could not read the receipt. Try again." }
  }
  if (!row) return { error: "Receipt not found." }
  // a SENT receipt is a legal ATO tax receipt already delivered to the
  // donor — a double-click or retry must never re-email it or overwrite
  // sentAt/sentById. Same freeze rule as updateDgrReceipt/deleteDgrReceipt.
  if (row.status === DGR_STATUS.SENT) return { error: "This receipt has already been sent." }
  // UNKNOWN, or a SENDING claim gone stale (crashed send): may already have reached the donor.
  const possiblyDelivered = isDgrPossiblyDelivered(row.status, row.sentAt)
  if (bulkOnly && possiblyDelivered) return { error: BULK_CHECK_ERROR }
  if (row.status === DGR_STATUS.SENDING && !possiblyDelivered) return { error: SEND_RACE_ERROR }
  if (confirmedEmail != null) {
    const stored = safeDecrypt(row.donorEmail).trim().toLowerCase()
    if (stored !== confirmedEmail.trim().toLowerCase())
      return { error: "The donor email has changed since you opened this. Refresh and confirm the new address." }
  }

  // Atomically claim the row BEFORE the slow render+email. Only a DRAFT/FAILED
  // row is claimable, plus UNKNOWN or a stale SENDING (possibly delivered): its content is frozen, so
  // a resend after staff check can only repeat the identical receipt; the conditional updateMany flips it to SENDING so a
  // concurrent double-click / parallel retry finds no claimable row — it can
  // neither re-email the donor nor let a losing failure overwrite the winner's
  // SENT with FAILED. Every finalize below is likewise guarded on `SENDING`, so
  // only this claimant writes the terminal state. A row wedged in
  // SENDING by a mid-send crash is recovered by resending it (like UNKNOWN) once
  // the claim time stored in sentAt is older than DGR_SEND_STALE_MS.
  // Read strict church settings BEFORE claiming the row: a strict read
  // rejects on a cold-cache/transient DB error, and if that happened after the
  // claim flipped the row to SENDING (outside the delivery try) the receipt would
  // wedge in SENDING and fail every future claim until an operator edits it.
  // Reading first means a transient failure aborts with the row still DRAFT/FAILED
  // and retryable.
  // An UNKNOWN row may already have reached the donor: its first document (issuer snapshot,
  // issue date, encrypted PDF) was stored on that attempt and a retry must resend exactly that.
  const keptSnapshot = possiblyDelivered ? parseIssuerSnapshot(row.issuer) : null
  // A legacy stale SENDING row (claimed before issuer snapshots existed) has no first document to repeat:
  // a resend would use live settings and createdAt, possibly a different document from the one the donor may hold.
  if (row.status === DGR_STATUS.SENDING && possiblyDelivered && !keptSnapshot) return { error: SEND_NO_SNAPSHOT_ERROR }
  // A usable snapshot carries the whole issuer identity, so the strict live settings read is skipped.
  let church: Pick<ChurchSettings, "name" | "abn" | "address" | "email">
  if (keptSnapshot) {
    church = { name: keptSnapshot.churchName, address: keptSnapshot.churchAddress, abn: keptSnapshot.churchAbn, email: keptSnapshot.churchEmail }
  } else {
    const churchRes = await getChurchSettingsForReceipt()
    if ("error" in churchRes) return { error: churchRes.error }
    church = churchRes.church
  }
  const receipt = await getReceiptSettings()
  let keptPdf: Uint8Array | null = null
  if (keptSnapshot && row.frozenPdf) {
    try {
      keptPdf = decryptBytes(row.frozenPdf)
    } catch {
      keptPdf = null
    }
  }
  const liveModel = buildDgrPdfModel(
    {
      receiptNo: row.receiptNo,
      fyEndYear: row.fyEndYear,
      // The issue date is the send date in the church's timezone, not the UTC day the draft was made.
      // A retry of a possibly delivered UNKNOWN row without a snapshot keeps createdAt, the date the first send used.
      issueDate: possiblyDelivered ? row.createdAt : sydneyToday(),
      donorName: row.donorName,
      lines: row.lines as DgrLine[],
    },
    church,
    receipt
  )
  // Snapshot wins even when the stored PDF is unreadable: the re-render then keeps the first
  // attempt's issue date and issuer details, so the number and date never change.
  const model = keptSnapshot ? { ...liveModel, ...keptSnapshot } : liveModel

  // The claim time doubles as the claim token: every finalizing write below matches it, so a
  // stale send (its row edited back to DRAFT and claimed again) cannot overwrite the newer claim.
  const claimAt = new Date()
  // Claim only the status this document was built from: if a parallel send moved the row
  // (e.g. DRAFT to UNKNOWN with its own stored PDF) after our read, we must not email a different document.
  const claimable: DgrReceiptStatus[] = [DGR_STATUS.DRAFT, DGR_STATUS.FAILED, DGR_STATUS.UNKNOWN, DGR_STATUS.SENDING]
  if (!claimable.includes(row.status)) return { error: SEND_RACE_ERROR }
  // Claim only the content this document was built from (#914): an edit landing between the
  // read and the claim must not let us freeze and email the old copy. updateDgrReceipt is the
  // only content writer and always re-encrypts donorEmail with a fresh random IV, so the stored
  // ciphertext changes on every edit and works as a version token without a schema column.
  // donorName and totalAmount are matched too, as a cheap guard should a future writer skip the email.
  const claim = await prisma.dgrReceipt.updateMany({
    // A stale SENDING row is matched on its claim time too, so a fresh claim by another send is not taken over.
    where: {
      id,
      status: row.status,
      donorEmail: row.donorEmail,
      donorName: row.donorName,
      totalAmount: row.totalAmount,
      ...(row.status === DGR_STATUS.SENDING ? { sentAt: row.sentAt } : {}),
    },
    // A first attempt stores the issuer snapshot (incl. issue date) with the claim, so a crash after
    // the provider accepted the mail leaves the exact document behind for a later resend.
    data: {
      status: DGR_STATUS.SENDING,
      errorMessage: null,
      sentAt: claimAt,
      ...(possiblyDelivered ? {} : { issuer: toIssuerSnapshot(model) }),
    },
  })
  if (claim.count === 0) return claimLostError(id, row.status)

  let frozenPdf: ReturnType<typeof encryptBytes> | undefined
  try {
    const pdf = keptPdf ?? (await renderDgrReceiptPdf(model))
    // Encrypt before the email goes out: a failure here must not happen after delivery.
    frozenPdf = encryptBytes(pdf)
    await sendDgrReceiptEmail(safeDecrypt(row.donorEmail), Buffer.from(pdf), {
      receiptNo: row.receiptNo,
      fyLabel: fyLabel(row.fyEndYear),
      churchName: model.churchName,
      donorName: row.donorName,
      churchAbn: model.churchAbn,
      churchAddress: model.churchAddress,
      churchEmail: model.churchEmail,
      issueDate: model.issueDate,
      documentTitle: model.documentTitle,
      totalLabel: model.totalLabel,
      totalDonationsLabel: model.totalDonationsLabel,
      coveredPeriod: model.coveredPeriod,
    })
  } catch (e) {
    // Never log the raw error — SMTP messages can embed the recipient email.
    logger.error("sendDgrReceipt delivery failed", { receiptNo: row.receiptNo })
    if (isAmbiguousDeliveryError(e)) {
      // The provider may have accepted the mail before the connection dropped.
      // UNKNOWN is frozen like SENT (no edit, no delete), so the donor can never
      // end up with two different documents under one receipt number. sentAt
      // keeps the attempt time.
      const message = "Delivery status unknown: the receipt may have been delivered, check before resending."
      await prisma.dgrReceipt.updateMany({
        where: { id, status: DGR_STATUS.SENDING, sentAt: claimAt },
        // Keep the first document so a retry reuses it: number, date and PDF never change.
        data: { status: DGR_STATUS.UNKNOWN, errorMessage: message, issuer: toIssuerSnapshot(model), ...(frozenPdf ? { frozenPdf } : {}) },
      })
      await logAudit(uid, "DGR_RECEIPT_FAILED", "DgrReceipt", id, { receiptNo: row.receiptNo, outcome: "unknown" })
      revalidatePath(LIST_PATH)
      return { error: message }
    }
    if (possiblyDelivered) {
      // This was a resend of a possibly-delivered receipt: a definite failure now says
      // nothing about the earlier attempt, so it stays frozen (no edit, no delete).
      const message = "Resend failed, but the earlier attempt may have been delivered. Check before resending."
      await prisma.dgrReceipt.updateMany({
        where: { id, status: DGR_STATUS.SENDING, sentAt: claimAt },
        data: { status: DGR_STATUS.UNKNOWN, errorMessage: message },
      })
      await logAudit(uid, "DGR_RECEIPT_FAILED", "DgrReceipt", id, { receiptNo: row.receiptNo, outcome: "unknown" })
      revalidatePath(LIST_PATH)
      return { error: message }
    }
    // Terminal-state recovery: write FAILED unconditionally and audit best-effort. A rolled-back
    // flip would leave the row wedged in SENDING (a stale SENDING claim is resendable, a live one is not).
    await prisma.dgrReceipt.updateMany({
      where: { id, status: DGR_STATUS.SENDING, sentAt: claimAt },
      data: { status: DGR_STATUS.FAILED, errorMessage: "Email delivery failed. Please try again.", sentAt: null },
    })
    await logAudit(uid, "DGR_RECEIPT_FAILED", "DgrReceipt", id, { receiptNo: row.receiptNo })
    revalidatePath(LIST_PATH)
    return { error: "Could not email the receipt. It has been marked failed." }
  }

  const sent = await prisma.dgrReceipt.updateMany({
    where: { id, status: DGR_STATUS.SENDING, sentAt: claimAt },
    data: {
      status: DGR_STATUS.SENT,
      sentAt: new Date(),
      sentById: uid,
      errorMessage: null,
      // Freeze what the donor received so later settings edits never change the office copy.
      issuer: toIssuerSnapshot(model),
      frozenPdf,
    },
  })
  if (sent.count === 0) {
    // The row left SENDING while the email was in flight (e.g. a stale claim was edited):
    // the donor has the receipt but the books do not say so. Do not claim success.
    logger.error("sendDgrReceipt could not record SENT", { receiptNo: row.receiptNo })
    await logAudit(uid, "DGR_RECEIPT_SENT", "DgrReceipt", id, { receiptNo: row.receiptNo, statusRecorded: false })
    revalidatePath(LIST_PATH)
    return { error: "The email was sent, but the receipt status could not be updated. Check it before resending." }
  }
  await logAudit(uid, "DGR_RECEIPT_SENT", "DgrReceipt", id, { receiptNo: row.receiptNo })
  revalidatePath(LIST_PATH)
  return { success: "Receipt emailed." }
}

/** Most receipts one bulk send will process, so a single request stays bounded. */
const BULK_SEND_CAP = DGR_BULK_SEND_CAP

/** True for a send error that means the donor may already hold the receipt (not a definite failure). */
function mayHaveBeenDelivered(message: string): boolean {
  return /may have been delivered|delivery status unknown|email was sent/i.test(message)
}

/** True when the receipt was not sent because another send already took it (so it is not a failure). */
function alreadyHandled(message: string): boolean {
  return message === SEND_RACE_ERROR || message === SEND_SENT_ERROR
}

/** One receipt picked for a bulk run; `retry` marks a previously FAILED receipt (vs a draft). */
type BulkRow = { id: number; receiptNo: string; seq: number; retry: boolean }

/**
 * Pick the unsent receipts for one bulk run: up to BULK_SEND_CAP + 1 rows (the extra one signals "more remain").
 * Drafts (including an edited, previously failed receipt) go first; failed receipts only use the capacity left over, so a run of
 * persistently failing receipts can never keep later drafts from being attempted. Failed receipts at or
 * before `failedAfterSeq` (already retried by an earlier run of the same session) are skipped, so repeat
 * runs advance past persistent failures instead of re-attempting the same oldest ones.
 *
 * @param year Financial year end.
 * @param failedAfterSeq Continuation cursor: only retry FAILED receipts with a higher seq (0 = from the start).
 */
async function selectBulkSendRows(year: number, failedAfterSeq = 0): Promise<BulkRow[]> {
  const drafts = await prisma.dgrReceipt.findMany({
    where: { fyEndYear: year, status: DGR_STATUS.DRAFT },
    orderBy: { seq: "asc" },
    take: BULK_SEND_CAP + 1,
    select: { id: true, receiptNo: true, seq: true },
  })
  if (drafts.length > BULK_SEND_CAP) return drafts.map((d) => ({ ...d, retry: false }))
  const draftRows = drafts.map((d) => ({ ...d, retry: false }))
  // A concurrent send can move a selected draft to FAILED between the two reads: exclude those ids so the
  // same receipt is never counted twice (which would fake a "more remain" signal at exactly the cap).
  const findRetries = (afterSeq: number) =>
    prisma.dgrReceipt.findMany({
      where: {
        fyEndYear: year,
        status: DGR_STATUS.FAILED,
        id: { notIn: drafts.map((d) => d.id) },
        ...(afterSeq > 0 ? { seq: { gt: afterSeq } } : {}),
      },
      orderBy: { seq: "asc" },
      take: BULK_SEND_CAP + 1 - drafts.length,
      select: { id: true, receiptNo: true, seq: true },
    })
  let retries = await findRetries(failedAfterSeq)
  // Past the last failed receipt after the cursor: wrap around to the start so every one gets another try.
  if (retries.length === 0 && failedAfterSeq > 0) retries = await findRetries(0)
  return [...draftRows, ...retries.map((r) => ({ ...r, retry: true }))]
}

/** Running outcome of one bulk send: counts and receipt numbers per outcome. */
type BulkTally = { sent: number; processed: number; failed: string[]; check: string[]; skipped: string[] }

/**
 * Record one receipt's send result into the tally.
 *
 * @param tally Tally to update in place.
 * @param receiptNo Receipt number the result belongs to.
 * @param res Result of the single send.
 * @returns True when the run must stop (mail provider may be down).
 */
function recordBulkResult(tally: BulkTally, receiptNo: string, res: Awaited<ReturnType<typeof sendDgrReceiptImpl>>): boolean {
  if (!("error" in res)) {
    tally.sent++
    return false
  }
  if (res.error === BULK_CHECK_ERROR) {
    // Left UNKNOWN/SENDING by another send after the batch was selected: staff must check it, not us.
    tally.check.push(receiptNo)
    return false
  }
  if (mayHaveBeenDelivered(res.error)) {
    tally.check.push(receiptNo)
    // The mail provider may be down or dropping connections: stop rather than freeze more receipts as UNKNOWN.
    return !res.error.includes("email was sent")
  }
  if (alreadyHandled(res.error)) {
    // Claimed or sent by another send after the batch was selected: not our failure, but not our send either.
    tally.skipped.push(receiptNo)
    return false
  }
  tally.failed.push(`${receiptNo} (${res.error})`)
  return false
}

/**
 * Send each receipt of the batch in order, stopping early on a delivery problem.
 *
 * @param batch Receipts to send.
 * @returns The tally of outcomes.
 */
async function runBulkSend(batch: { id: number; receiptNo: string }[]): Promise<BulkTally> {
  const tally: BulkTally = { sent: 0, processed: 0, failed: [], check: [], skipped: [] }
  for (const r of batch) {
    tally.processed++
    let res: Awaited<ReturnType<typeof sendDgrReceiptImpl>>
    try {
      res = await sendDgrReceiptImpl(r.id, undefined, true)
    } catch (err) {
      // An unexpected throw may have happened after the email left: report it and stop, never lose the summary.
      logger.error("Bulk DGR send threw", { receiptNo: r.receiptNo, type: err instanceof Error ? err.name : "unknown" })
      tally.check.push(r.receiptNo)
      break
    }
    if (recordBulkResult(tally, r.receiptNo, res)) break
  }
  return tally
}

/**
 * Build the summary message for a bulk run. Anything other than a complete run is an error so the confirm dialog stays open.
 *
 * @param tally Outcomes of the run.
 * @param batchSize Receipts selected for this run.
 * @param more True when unsent receipts remain beyond the cap.
 * @returns Success only for a complete run, else an error carrying the same message.
 */
function buildBulkSendResult(tally: BulkTally, batchSize: number, more: boolean): { error: string } | { success: string } {
  const { sent, processed, failed, check, skipped } = tally
  let message = `Sent ${sent} of ${batchSize} receipts.`
  if (failed.length > 0) message += ` Not sent: ${failed.join("; ")}.`
  if (check.length > 0) message += ` May already have been delivered, check before resending: ${check.join(", ")}.`
  if (skipped.length > 0) message += ` Skipped, already being sent or sent by another send: ${skipped.join(", ")}.`
  if (processed < batchSize) message += ` Stopped early after a delivery problem; ${batchSize - processed} receipts were not attempted.`
  if (more) message += ` More unsent receipts remain; run it again. A receipt that keeps failing needs fixing, or send the later ones on their own.`
  const complete = failed.length === 0 && check.length === 0 && skipped.length === 0 && processed === batchSize && !more
  return complete ? { success: message } : { error: message }
}

/**
 * A cursor-filtered run finished cleanly: report failed receipts at or before the cursor as remaining work.
 *
 * @param year Financial year of the run.
 * @param cursor Continuation cursor the run started from.
 * @param message Success summary of the run.
 * @returns The success unchanged, or an error when receipts remain or could not be counted.
 */
async function reportPassedOver(year: number, cursor: number, message: string): Promise<{ error: string } | { success: string }> {
  try {
    const passedOver = await prisma.dgrReceipt.count({
      where: { fyEndYear: year, status: DGR_STATUS.FAILED, seq: { lte: cursor } },
    })
    if (passedOver === 0) return { success: message }
    return { error: `${message} ${passedOver} earlier failed receipts were skipped and still need sending; run it again.` }
  } catch (err) {
    // Emails have already gone out: never replace the summary with a generic failure.
    logger.error("Bulk DGR skipped-failure count threw", { type: err instanceof Error ? err.name : "unknown" })
    return { error: `${message} Could not check for earlier failed receipts; run it again.` }
  }
}

/**
 * Email every unsent (DRAFT or FAILED) DGR receipt of one financial year, one after another.
 * DRAFT receipts are attempted before FAILED ones, so failures that keep recurring cannot starve later drafts.
 * ADMIN/PASTOR only. Each receipt goes through {@link sendDgrReceipt}, so claiming, freezing,
 * audit and failure handling are identical to a single send; a failure on one receipt never stops the rest.
 *
 * @param fyEndYear Calendar year the financial year ends in.
 * @param failedAfterSeq Optional continuation cursor from the previous run's `nextFailedAfterSeq`; failed
 *   receipts up to it are skipped so later ones get their turn. Omit to start from the oldest failed receipt.
 * @returns A summary message (sent / failed counts) plus `nextFailedAfterSeq` when the caller's cursor must change
 *   (0 = start over), or an error without it when nothing could be started.
 */
export async function sendDgrReceiptsForYear(
  fyEndYear: number,
  failedAfterSeq?: number
): Promise<{ error: string; nextFailedAfterSeq?: number } | { success: string; nextFailedAfterSeq?: number }> {
  return guardedAction(
    {
      guard: canAccessAccounting,
      feature: "dgrReceipts",
      args: z.tuple([
        z.number({ error: "Choose a financial year." }).int({ error: "Choose a financial year." }).min(MIN_YEAR, { error: "Choose a financial year." }).max(MAX_YEAR, { error: "Choose a financial year." }),
        z.number().int({ error: "Invalid continuation cursor." }).min(0, { error: "Invalid continuation cursor." }).max(2147483647, { error: "Invalid continuation cursor." }).optional(),
      ]),
    },
    [fyEndYear, failedAfterSeq],
    async (_ctx, [year, cursor]) => {
      const rows = await selectBulkSendRows(year, cursor ?? 0)
      if (rows.length === 0) return { error: "There are no unsent receipts for this financial year." }
      const batch = rows.slice(0, BULK_SEND_CAP)
      const more = rows.length > BULK_SEND_CAP

      const tally = await runBulkSend(batch)
      revalidatePath(LIST_PATH)
      let result = buildBulkSendResult(tally, batch.length, more)
      // A wrapped selection restarted from the oldest failed receipt, so the cursor must restart with it.
      const wrapped = rows.some((r) => r.retry && r.seq <= (cursor ?? 0))
      if ("success" in result && !wrapped && cursor) result = await reportPassedOver(year, cursor, result.success)
      const nextCursor = Math.max(wrapped ? 0 : (cursor ?? 0), ...batch.slice(0, tally.processed).filter((r) => r.retry).map((r) => r.seq))
      // Refusals omit the field so the caller keeps its cursor; a run that ends a sequence returns 0 to reset it.
      let next: { nextFailedAfterSeq?: number } = cursor ? { nextFailedAfterSeq: 0 } : {}
      if ((more || tally.processed < batch.length) && nextCursor > 0) next = { nextFailedAfterSeq: nextCursor }
      return { ...result, ...next }
    }
  )
}

/**
 * Fetch+decrypt a single donor's email on demand, so the new-receipt page never has to ship the
 * whole congregation's plaintext emails to the client (#PII). Gated like every other
 * mutation-adjacent action — accounting editors only.
 */
export async function getDonorEmail(personId: number): Promise<{ email: string | null } | { error: string }> {
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off
  if (!Number.isInteger(personId) || personId <= 0) return { error: "Invalid person." }
  const person = await prisma.person.findUnique({ where: { id: personId }, select: { email: true } })
  if (!person) return { error: "Person not found." }
  return { email: person.email ? safeDecrypt(person.email) : null }
}

export type DgrReceiptListRow = {
  id: number
  receiptNo: string
  fyLabel: string
  donorName: string
  /** Decrypted; shown only in the send-confirm dialog to accounting users. */
  donorEmail: string | null
  total: number
  status: DgrReceiptStatus
  sentAt: Date | null
}

/** List DGR receipts. Accounting viewers only. */
export async function listDgrReceipts(
  fyEndYear?: number
): Promise<DgrReceiptListRow[] | { error: string }> {
  const gate = await requireRoleOnly(canViewAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("dgrReceipts")
  if (off) return off

  // Only a whole-number year in range filters; anything else (a filter object, NaN) means "all years".
  const fy = typeof fyEndYear === "number" && Number.isInteger(fyEndYear) && fyEndYear >= MIN_YEAR && fyEndYear <= MAX_YEAR ? fyEndYear : undefined
  const rows = await prisma.dgrReceipt.findMany({
    where: fy ? { fyEndYear: fy } : {},
    // Always capped, so no argument can load the whole table in one request.
    take: fy ? LIST_ONE_YEAR_CAP : LIST_ALL_YEARS_CAP,
    orderBy: [{ fyEndYear: "desc" }, { seq: "desc" }],
    select: {
      id: true,
      receiptNo: true,
      fyEndYear: true,
      donorName: true,
      donorEmail: true,
      totalAmount: true,
      status: true,
      sentAt: true,
    },
  })

  return rows.map((r) => ({
    id: r.id,
    receiptNo: r.receiptNo,
    fyLabel: fyLabel(r.fyEndYear),
    donorName: r.donorName,
    donorEmail: r.donorEmail ? safeDecrypt(r.donorEmail) : null,
    total: Number(r.totalAmount),
    status: r.status,
    sentAt: r.sentAt,
  }))
}
