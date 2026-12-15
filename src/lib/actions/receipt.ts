"use server"

import { SendOutcome } from "@/lib/generated/prisma/enums"
import { logger } from "@/lib/logger"
import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { sendReceiptEmail } from "@/lib/email"
import { canAccessAccounting } from "@/lib/roleGuard"
import { logAudit } from "@/lib/audit"
import { encrypt, decrypt, safeDecrypt } from "@/lib/crypto"
import { format } from "date-fns"
import { endOfDayUTC } from "@/lib/dates"
import { toCents, centsToNumber } from "@/lib/formatting"
import type { ReceiptData } from "@/lib/emails/ReceiptEmail"
import { getChurchSettingsForReceipt } from "@/lib/churchSettings"
import { isValidEmail } from "@/lib/validation"
import { featureGuard } from "@/lib/featureFlags"
import { NOT_XFER, XFER_CODE } from "@/lib/xferAccount"
import { requireRole, requireRoleOnly } from "@/lib/requireRole"

// Double-click debounce window: a repeat send of the same receipt to the
// same recipient inside this window is treated as a no-op so a donor never gets
// two identical tax-receipt emails.
const RECEIPT_DEBOUNCE_MS = 10_000

const CONSENT_BLOCKED_MSG = "Recipient has not consented to email receipts"
const ARCHIVED_BLOCKED_MSG = "Recipient is archived"
const NOT_INCOME_MSG = "Receipts can only be sent for income transactions"

const MAX_RECEIPT_BATCH_SIZE = 200
const RECEIPT_FETCH_CAP = 500

export type SingleReceiptResult = { success: string } | { error: string }
export type BatchReceiptResult =
  | { sent: number; failed: number; errors: { transactionId: number; error: string }[] }
  | { error: string }

export type TransactionForReceipt = {
  id: number
  date: Date
  description: string
  account: string
  amount: number
  familyName: string | null
  personName: string | null
  defaultEmail: string | null
  lastSentAt: Date | null
}

/** `truncated` is true when more rows matched than the list shows (the first RECEIPT_FETCH_CAP, newest first). */
export type FetchResult = { transactions: TransactionForReceipt[]; truncated?: boolean } | { error: string }

function buildReceiptData(
  tx: {
    id: number
    date: Date
    description: string
    amount: { toString(): string }
    type: string
    account: { code: string; name: string }
    family: { name: string } | null
    person: { firstName: string; lastName: string } | null
    reference: string | null
    notes: string | null
  },
  church: { name: string; address: string; abn: string; email: string }
): ReceiptData {
  return {
    transactionId: tx.id,
    date: format(tx.date, "dd/MM/yyyy"),
    description: safeDecrypt(tx.description),
    // Format from exact integer cents, never a parseFloat round-trip of the
    // Decimal. centsToNumber(...) of a small integer is exact, so the
    // 2dp display is byte-identical to the stored value.
    amount: `$${centsToNumber(toCents(tx.amount)).toFixed(2)}`,
    type: tx.type as "INCOME" | "EXPENSE",
    account: `${tx.account.code} — ${tx.account.name}`,
    reference: tx.reference ? safeDecrypt(tx.reference) : undefined,
    // Internal notes are never put in a donor-facing email.
    familyName: tx.family?.name ?? undefined,
    personName: tx.person ? `${tx.person.firstName} ${tx.person.lastName}` : undefined,
    churchName: church.name,
    churchAddress: church.address,
    churchAbn: church.abn,
    churchEmail: church.email,
  }
}

/**
 * An official receipt only makes sense for money received: INCOME, and never on the internal-transfer
 * clearing account. Returns the block reason, or null to proceed.
 */
function checkReceiptable(tx: { type: string; account: { code: string } }): string | null {
  return tx.type === "INCOME" && tx.account.code !== XFER_CODE ? null : NOT_INCOME_MSG
}

/** Transaction shape the recipient gate needs (person + family with members). */
type ReceiptRecipientTx = {
  person: { emailConsent: boolean; archivedAt: Date | null } | null
  family: {
    archivedAt: Date | null
    people: { email: string | null; emailConsent: boolean; archivedAt: Date | null }[]
  } | null
}

/**
 * Recipient gate shared by the single and batch send paths: an archived or
 * opted-out recipient must not receive a receipt. Person-linked rows check that
 * person; family-only rows check the family and EVERY member whose email matches
 * `toEmail` (not just the first, so shared member emails are row-order independent).
 * Archived is checked before consent. Returns the block reason, or null to proceed.
 */
function checkReceiptRecipient(tx: ReceiptRecipientTx, toEmail: string): string | null {
  if (tx.person) {
    if (tx.person.archivedAt) return ARCHIVED_BLOCKED_MSG
    if (tx.person.emailConsent === false) return CONSENT_BLOCKED_MSG
    return null
  }
  if (!tx.family) return null
  if (tx.family.archivedAt) return ARCHIVED_BLOCKED_MSG
  const target = toEmail.toLowerCase()
  const matches = (tx.family.people ?? []).filter((p) => {
    if (!p.email) return false
    try {
      return decrypt(p.email).toLowerCase() === target
    } catch {
      // Corrupt/legacy member ciphertext can't be compared — treat as no-match.
      return false
    }
  })
  if (matches.some((m) => m.archivedAt)) return ARCHIVED_BLOCKED_MSG
  if (matches.some((m) => m.emailConsent === false)) return CONSENT_BLOCKED_MSG
  return null
}

/**
 * Re-read the recipient state and re-run the gate. Used right before a send, after
 * awaits during which another operator may have archived or opted out the recipient.
 * A transaction that vanished counts as blocked.
 */
async function recheckReceiptRecipient(transactionId: number, toEmail: string): Promise<string | null> {
  const fresh = await prisma.transaction.findUnique({
    where: { id: transactionId },
    select: {
      family: { select: { archivedAt: true, people: { select: { email: true, emailConsent: true, archivedAt: true } } } },
      person: { select: { emailConsent: true, archivedAt: true } },
    },
  })
  if (!fresh) return "Transaction not found"
  return checkReceiptRecipient(fresh, toEmail)
}

// Debounce: if an identical SUCCESS send to this recipient landed in the
// last few seconds, skip the resend. sentTo is encrypted with a random IV, so it
// can't be matched with a WHERE clause — decrypt the small recent set and compare.
//
// Residual race (best-effort): this check-then-send is NOT atomic — two
// concurrent requests for the same transaction+recipient can both pass this
// check before either has written a SUCCESS row, and both deliver the email.
// Running the check as late as possible (right before the send, after the
// church-settings/data-build work above) minimizes — but cannot eliminate —
// that window. A real fix needs a deterministic recipient key (e.g. an HMAC
// hash column with a DB `@@unique`) so the database itself rejects the
// duplicate; that's a schema migration and is intentionally out of scope here.
async function wasReceiptRecentlySent(transactionId: number, toEmail: string): Promise<boolean> {
  const recent = await prisma.receiptSend.findMany({
    where: { transactionId, status: SendOutcome.SUCCESS, sentAt: { gte: new Date(Date.now() - RECEIPT_DEBOUNCE_MS) } },
    select: { sentTo: true },
  })
  return recent.some((r) => safeDecrypt(r.sentTo).toLowerCase() === toEmail.toLowerCase())
}

/** Email one giving receipt. ADMIN/PASTOR only. */
export async function sendSingleReceipt(
  transactionId: number,
  toEmail: string
): Promise<SingleReceiptResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("receipts")
  if (off) return off

  if (!isValidEmail(toEmail)) return { error: "Invalid email address" }

  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: {
      account: { select: { code: true, name: true } },
      family: {
        select: { name: true, archivedAt: true, people: { select: { email: true, emailConsent: true, archivedAt: true } } },
      },
      person: { select: { firstName: true, lastName: true, emailConsent: true, archivedAt: true } },
    },
  })
  if (!tx) return { error: "Transaction not found" }

  const notReceiptable = checkReceiptable(tx)
  if (notReceiptable) return { error: notReceiptable }

  const sentById = gate.actor

  const blockReason = checkReceiptRecipient(tx, toEmail)
  if (blockReason) return { error: blockReason }

  const churchRes = await getChurchSettingsForReceipt()
  if ("error" in churchRes) return { error: churchRes.error }
  const church = churchRes.church
  const data = buildReceiptData(tx, church)

  if (await wasReceiptRecentlySent(transactionId, toEmail)) {
    return { success: `Receipt already sent to ${toEmail}` }
  }

  // Recipient may have been archived/opted out during the awaits above.
  const lateBlock = await recheckReceiptRecipient(transactionId, toEmail)
  if (lateBlock) return { error: lateBlock }

  try {
    await sendReceiptEmail(toEmail, data)
  } catch {
    // Never log the raw error — nodemailer/SMTP messages embed the recipient
    // address. Log a stable message + the non-PII transactionId only.
    logger.error("[receipt] sendSingleReceipt failed", { transactionId })
    await prisma.receiptSend.create({
      data: { transactionId, sentTo: encrypt(toEmail), sentById, status: SendOutcome.FAILED, errorMessage: "Email delivery failed" },
    })
    return { error: "Email delivery failed" }
  }

  // The email is already delivered at this point — a failure persisting the
  // audit row must never be reported as a send failure: the donor
  // already has the receipt, so returning an error here would make an operator
  // resend a receipt that was never actually missing.
  try {
    await prisma.receiptSend.create({
      data: { transactionId, sentTo: encrypt(toEmail), sentById, status: SendOutcome.SUCCESS },
    })
  } catch (err) {
    logger.error("[receipt] failed to persist SUCCESS receiptSend after delivery", {
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  // Recipient address deliberately not logged (PII); the ReceiptSend row holds it encrypted.
  await logAudit(sentById, "RECEIPT_SENT", "Transaction", transactionId)
  revalidatePath(`/accounting/transactions/${transactionId}`)
  return { success: `Receipt sent to ${toEmail}` }
}

/**
 * Email a batch of giving receipts. ADMIN/PASTOR only. Each row is gated against the
 * pre-loop snapshot, then re-checked against fresh DB state right before its send so
 * a recipient archived or opted out mid-batch is skipped (reported in `errors`).
 */
export async function sendBatchReceipts(
  rows: { transactionId: number; toEmail: string }[]
): Promise<BatchReceiptResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("receipts")
  if (off) return off
  if (rows.length > MAX_RECEIPT_BATCH_SIZE) return { error: `Max ${MAX_RECEIPT_BATCH_SIZE} per batch` }

  const sentById = gate.actor
  const churchRes = await getChurchSettingsForReceipt()
  if ("error" in churchRes) return { error: churchRes.error }
  const church = churchRes.church
  let sent = 0
  let failed = 0
  const errors: { transactionId: number; error: string }[] = []

  // Fetch every referenced transaction in ONE query, then index by id.
  const ids = Array.from(new Set(rows.map((r) => r.transactionId)))
  const txList = await prisma.transaction.findMany({
    where: { id: { in: ids } },
    include: {
      account: { select: { code: true, name: true } },
      family: {
        select: { name: true, archivedAt: true, people: { select: { email: true, emailConsent: true, archivedAt: true } } },
      },
      person: { select: { firstName: true, lastName: true, emailConsent: true, archivedAt: true } },
    },
  })
  const txById = new Map(txList.map((tx) => [tx.id, tx]))

  // Dedup guard: a batch containing the same (transactionId, toEmail)
  // pair more than once must send once, not once per row. The first occurrence
  // of a pair gets full normal treatment (invalid/not-found/consent/send); any
  // exact repeat is reported as a skipped duplicate instead of re-sent.
  const seenPairs = new Set<string>()

  for (const row of rows) {
    const dedupeKey = `${row.transactionId}:${row.toEmail.toLowerCase()}`
    if (seenPairs.has(dedupeKey)) {
      failed++
      errors.push({ transactionId: row.transactionId, error: "Duplicate recipient — already processed in this batch" })
      continue
    }
    seenPairs.add(dedupeKey)

    if (!isValidEmail(row.toEmail)) {
      failed++
      errors.push({ transactionId: row.transactionId, error: "Invalid email address" })
      continue
    }
    const tx = txById.get(row.transactionId)
    if (!tx) {
      failed++
      errors.push({ transactionId: row.transactionId, error: "Transaction not found" })
      continue
    }
    const notReceiptable = checkReceiptable(tx)
    if (notReceiptable) {
      failed++
      errors.push({ transactionId: row.transactionId, error: notReceiptable })
      continue
    }
    // Recipient gate. A block is reported (not silently dropped) so the operator
    // sees why a receipt wasn't sent and it isn't mistaken for a successful send.
    const blockReason = checkReceiptRecipient(tx, row.toEmail)
    if (blockReason) {
      failed++
      errors.push({ transactionId: row.transactionId, error: blockReason })
      continue
    }
    // txById is a snapshot from before the loop; an operator may have archived or
    // opted out this recipient while earlier rows were sending. Re-read just
    // before the send (1 extra query per row, max MAX_RECEIPT_BATCH_SIZE).
    let lateBlock: string | null
    try {
      lateBlock = await recheckReceiptRecipient(row.transactionId, row.toEmail)
    } catch {
      // Fail closed for this row only: never send unverified, never log raw
      // error text (may embed the address), keep earlier results and go on.
      logger.error("[receipt] sendBatchReceipts recheck failed", { transactionId: row.transactionId })
      failed++
      errors.push({ transactionId: row.transactionId, error: "Could not verify recipient" })
      continue
    }
    if (lateBlock) {
      failed++
      errors.push({ transactionId: row.transactionId, error: lateBlock })
      continue
    }
    const data = buildReceiptData(tx, church)
    // Write the ReceiptSend row immediately after each attempt — not in a single
    // createMany after the loop. An interrupted batch would otherwise leave
    // already-delivered emails with no record (lastSentAt null), so a re-send
    // would show them unsent and double-send receipts to members.
    try {
      await sendReceiptEmail(row.toEmail, data)
    } catch {
      // Never log the raw error — nodemailer/SMTP messages embed the recipient
      // address. transactionId is non-PII.
      logger.error("[receipt] sendBatchReceipts failed", { transactionId: row.transactionId })
      try {
        await prisma.receiptSend.create({
          data: {
            transactionId: row.transactionId,
            sentTo: encrypt(row.toEmail),
            sentById,
            status: SendOutcome.FAILED,
            errorMessage: "Email delivery failed",
          },
        })
      } catch (writeErr) {
        // A DB error persisting the FAILED row must not abort the remaining rows
        // or skip the final logAudit — log and carry on.
        logger.error("[receipt] failed to persist FAILED receiptSend", { transactionId: row.transactionId, error: writeErr instanceof Error ? writeErr.message : String(writeErr) })
      }
      failed++
      errors.push({ transactionId: row.transactionId, error: "Email delivery failed" })
      continue
    }

    // The email is already delivered at this point — a failure persisting the
    // audit row must never be reported as a send failure: the recipient
    // already has the receipt, so counting this row as failed would make an
    // operator resend a receipt that was never actually missing.
    try {
      await prisma.receiptSend.create({
        data: { transactionId: row.transactionId, sentTo: encrypt(row.toEmail), sentById, status: SendOutcome.SUCCESS },
      })
    } catch (err) {
      logger.error("[receipt] failed to persist SUCCESS receiptSend after delivery", {
        transactionId: row.transactionId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    sent++
  }

  await logAudit(sentById, "RECEIPT_BATCH_SENT", "Transaction", undefined, { count: rows.length, sent, failed })
  revalidatePath("/accounting/receipt-audit")
  return { sent, failed, errors }
}

/**
 * Prefill address for a receipt row. An archived or opted-out person gets no
 * prefill (the send gate would block it anyway), and an archived family is skipped.
 * Falls back to the first family member (query order) whose address passes the
 * send gate, i.e. no member sharing that address is archived or opted out.
 */
function defaultReceiptEmail(tx: {
  person: { email: string | null; emailConsent: boolean; archivedAt: Date | null } | null
  family: {
    archivedAt: Date | null
    people: { email: string | null; emailConsent: boolean; archivedAt: Date | null }[]
  } | null
}): string | null {
  if (tx.person) {
    if (tx.person.archivedAt || tx.person.emailConsent === false) return null
    if (tx.person.email) return safeDecrypt(tx.person.email)
  }
  if (!tx.family || tx.family.archivedAt) return null
  for (const m of tx.family.people) {
    if (!m.email || m.archivedAt || m.emailConsent === false) continue
    const addr = safeDecrypt(m.email)
    if (!isValidEmail(addr)) continue
    if (checkReceiptRecipient({ person: null, family: tx.family }, addr) === null) return addr
  }
  return null
}

/** List giving transactions in a date range for receipting. ADMIN/PASTOR only: rows carry decrypted member emails. */
export async function fetchTransactionsForReceipt(
  from: string,
  to: string,
  accountId?: number,
  /** Hide transactions that already have a successfully sent receipt. */
  unreceiptedOnly = false
): Promise<FetchResult> {
  // Rows include decrypted member emails, so this matches the send actions and the
  // /accounting/send-receipts page (ADMIN/PASTOR). AUDITOR gets no member contact details.
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("receipts")
  if (off) return off

  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) return { error: "Invalid date range" }
  const fromDate = new Date(from)
  const toDate = new Date(to)
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()))
    return { error: "Invalid date range" }

  const rows = await prisma.transaction.findMany({
    where: {
      date: { gte: fromDate, lte: endOfDayUTC(toDate) },
      type: "INCOME",
      ...NOT_XFER,
      ...(accountId ? { accountId } : {}),
      ...(unreceiptedOnly ? { receiptSends: { none: { status: SendOutcome.SUCCESS } } } : {}),
    },
    orderBy: { date: "desc" },
    // One extra row tells us whether the list was cut off.
    take: RECEIPT_FETCH_CAP + 1,
    include: {
      account: { select: { code: true, name: true } },
      family: {
        select: {
          name: true,
          archivedAt: true,
          people: {
            // All members with an email, not just eligible ones: the prefill must see
            // archived/opted-out members sharing an address to match the send gate.
            select: { email: true, emailConsent: true, archivedAt: true },
            where: { email: { not: null } },
            // Same deterministic order as loadStatementFamilies: HEAD first, then name, then id.
            orderBy: [{ role: "asc" }, { firstName: "asc" }, { lastName: "asc" }, { id: "asc" }],
          },
        },
      },
      person: { select: { firstName: true, lastName: true, email: true, emailConsent: true, archivedAt: true } },
      receiptSends: { orderBy: { sentAt: "desc" }, take: 1, select: { sentAt: true } },
    },
  })

  const truncated = rows.length > RECEIPT_FETCH_CAP
  const transactions: TransactionForReceipt[] = rows.slice(0, RECEIPT_FETCH_CAP).map((tx) => ({
    id: tx.id,
    date: tx.date,
    description: safeDecrypt(tx.description),
    account: `${tx.account.code} — ${tx.account.name}`,
    amount: centsToNumber(toCents(tx.amount)),
    familyName: tx.family?.name ?? null,
    personName: tx.person ? `${tx.person.firstName} ${tx.person.lastName}` : null,
    defaultEmail: defaultReceiptEmail(tx),
    lastSentAt: tx.receiptSends[0]?.sentAt ?? null,
  }))

  return { transactions, truncated }
}
