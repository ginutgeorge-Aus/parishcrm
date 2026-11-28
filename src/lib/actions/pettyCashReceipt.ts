"use server"

import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { redirect } from "next/navigation"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting, isAdmin } from "@/lib/roleGuard"
import { toCents, sessionDateFromTitle } from "@/lib/formatting"
import { readFloatSnapshotTx, NegativeFloatError } from "./pettyCashFloat"
import { encrypt, safeDecrypt } from "@/lib/crypto"
import { logPettyCashEntryAuditTx, logPettyCashEntryDeletedAuditTx } from "@/lib/pettyCashAuditTx"
import { assertUnlocked, assertUnlockedTx, holdAccountingLock } from "@/lib/accountingLock"
import { retentionFloor, retentionError } from "@/lib/retention"
import { MONEY_DECIMAL_RE, isOversizeMoney, isP2034 } from "@/lib/validation"
import type { Prisma } from "@/lib/generated/prisma/client"
import { validateAccount } from "./transaction"
import { accountMatches } from "@/lib/accountMatches"
import { serializableWrite } from "@/lib/serializableWrite"
import { validateFund } from "./fund"
import { getCashAccount } from "@/lib/paymentAccounts"
import { createReceiptEntry, revalidatePettyCashPaths, PETTY_CASH_BUSY, PETTY_CASH_GONE, assertSessionOpenTx, assertMirrorNotReconciledTx, SessionClosedError, RECONCILED_EDIT_ERROR, RECONCILED_DELETE_ERROR, SUBMISSION_TOKEN_REUSED_ERROR, parseSubmissionToken, type SubmissionTokenLookup } from "./pettyCashEntry"
import { makeReplayDone, makeOrReplay, resolveCreateWriteError, AuditWriteError, auditFailed } from "./pettyCashWriteErrors"
import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"

// --- Receipts ---

const ReceiptSchema = z.object({
  accountId: z.string().min(1, "Select a category").transform((v) => Number.parseInt(v, 10)).refine((v) => v > 0, "Select a category"),
  personId: z
    .string()
    .optional()
    .transform((v) => (v && v !== "" ? Number.parseInt(v, 10) : undefined))
    .refine((v) => v === undefined || (Number.isInteger(v) && v > 0), "Invalid donor"),
  serviceTypeId: z
    .string()
    .optional()
    .transform((v) => (v && v !== "" ? Number(v) : undefined))
    .refine((v) => v === undefined || (Number.isInteger(v) && v > 0), "Invalid service type"),
  amount: z
    .string()
    .min(1, "Amount is required")
    // Reject >2dp before parse — the column is Decimal(10,2) and the value is
    // mirrored to the Transaction ledger; silent truncation would corrupt
    // reconciliation (matches openingBalance).
    .refine((v) => MONEY_DECIMAL_RE.test(v), "Amount: max 2 decimal places")
    .refine((v) => !isOversizeMoney(v), "Amount too large (max 99,999,999.99)")
    // Pass the validated string straight to Prisma's Decimal column — never
    // parseFloat into a JS number, which can lose precision on large amounts
    // before storage (matches transaction.ts policy).
    .refine((v) => toCents(v) > 0, "Amount must be positive"),
  notes: z.string().max(500).optional().transform((v) => v || undefined),
  fundId: z.string().optional().transform((v) => (v && v !== "" ? Number(v) : null)),
  // Likely-duplicate confirmation: set by the "Post anyway" resubmit
  // when createReceipt has already warned about a matching prior entry in this
  // session. Never persisted — receiptCreateData only reads named fields off
  // parsed.data, so this can't leak into the Prisma payload.
  confirmDuplicate: z.string().optional().transform((v) => v === "true"),
  // Negative-float confirmation on edit (AUD-3-04): set by the "Record anyway"
  // resubmit when reducing this receipt would drive the session balance below zero.
  confirmNegative: z.string().optional().transform((v) => v === "true"),
})

// fundId === null means the field was left unset — nothing to validate.
// Otherwise the id must resolve to a valid (by default active) Fund.
async function validateReceiptFund(fundId: number | null): Promise<string | null> {
  if (fundId == null) return null
  return (await validateFund(fundId)) ? null : "Invalid fund"
}

// Likely-duplicate guard: a manually-keyed petty-cash receipt has no
// unique constraint, so a double-submit silently creates two receipt rows AND
// two mirrored Transaction ledger rows — inflating the session cash balance
// and the P&L. Warn (don't hard-block) on an existing receipt in the SAME
// session matching date + amount + account + donor + notes. Mirrors the
// createExpense / createTransaction guards. The form resubmits
// with confirmDuplicate to post it anyway — confirmDuplicate short-circuits
// straight to "no warning" so the resubmit skips the (now redundant) lookup.
async function findDuplicateReceiptWarning(
  sessionId: number,
  sessionDate: Date,
  data: { amount: string; accountId: number; personId: number | undefined; notes: string | undefined; confirmDuplicate: boolean }
): Promise<string | null> {
  if (data.confirmDuplicate) return null
  const candidates = await prisma.pettyCashReceipt.findMany({
    where: {
      sessionId, date: sessionDate, amount: data.amount,
      accountId: data.accountId, personId: data.personId ?? null,
    },
    select: { notes: true },
  })
  // notes is encrypted with a random IV, so decrypt candidates to compare.
  // safeDecrypt (not decrypt): a corrupt/unrotated-key row must not throw and
  // block this create; it just fails to match.
  const wantNotes = data.notes ?? ""
  const isDuplicate = candidates.some((c) => (c.notes ? safeDecrypt(c.notes) : "") === wantNotes)
  return isDuplicate
    ? "Possible duplicate: a receipt with the same date, amount, category, donor, and notes already exists in this session. Submit again to post it anyway."
    : null
}

/** The submitted receipt fields compared against a stored receipt to decide replay vs reuse. */
type ReceiptSubmission = {
  sessionId: number
  amount: string
  accountId: number
  personId: number | undefined
  serviceTypeId: number | undefined
  fundId: number | null
  notes: string | undefined
}

/**
 * Looks up the receipt already carrying this form submission token (#487).
 * "replay" only when every persisted field of the submission matches the stored
 * receipt (the date is fixed by the session): Back/forward can restore a cached
 * form with its old token, and an edited receipt entered there must not be
 * silently dropped — that is "reused". Runs before the duplicate warning, inside
 * the write transaction, and after a P2002 on the token's unique index.
 */
async function receiptTokenState(
  db: Pick<Prisma.TransactionClient, "pettyCashReceipt">,
  token: string,
  sub: ReceiptSubmission,
): Promise<SubmissionTokenLookup> {
  const prior = await db.pettyCashReceipt.findUnique({
    where: { submissionToken: token },
    select: { id: true, sessionId: true, amount: true, accountId: true, personId: true, serviceTypeId: true, fundId: true, notes: true },
  })
  if (!prior) return { state: "unused" }
  const same =
    prior.sessionId === sub.sessionId &&
    toCents(String(prior.amount)) === toCents(sub.amount) &&
    prior.accountId === sub.accountId &&
    (prior.personId ?? undefined) === sub.personId &&
    (prior.serviceTypeId ?? undefined) === sub.serviceTypeId &&
    (prior.fundId ?? null) === sub.fundId &&
    (prior.notes ? safeDecrypt(prior.notes) : undefined) === sub.notes
  return { state: same ? "replay" : "reused", id: prior.id }
}

/**
 * Record a petty cash receipt. ADMIN/PASTOR only. A replayed submission (same
 * form `submissionToken` as a committed receipt) redirects to the session
 * without creating a second receipt or ledger mirror (#487).
 */
export async function createReceipt(
  sessionId: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const session = await auth()
  if (!canAccessAccounting(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("pettyCash")
  if (off) return off
  const parsed = ReceiptSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const tokenParsed = parseSubmissionToken(formData)
  if ("error" in tokenParsed) return { error: tokenParsed.error }
  const token = tokenParsed.token
  const sub: ReceiptSubmission = {
    sessionId, amount: parsed.data.amount, accountId: parsed.data.accountId,
    personId: parsed.data.personId, serviceTypeId: parsed.data.serviceTypeId,
    fundId: parsed.data.fundId, notes: parsed.data.notes,
  }
  const replayDone = makeReplayDone(sessionId)
  /** Returns `error`, unless a concurrent twin committed this very receipt meanwhile — then redirects. */
  const orReplay = makeOrReplay(token, () => receiptTokenState(prisma, token!, sub), replayDone)
  // Replay check runs first — before the session-closed / period-lock guards and
  // the duplicate warning: a lost-response retry after the session closed or the
  // period locked must still land on the session page, and the earlier attempt's
  // own row would otherwise trip "Possible duplicate".
  if (token) {
    const { state } = await receiptTokenState(prisma, token, sub)
    if (state === "replay") return replayDone()
    if (state === "reused") return { error: SUBMISSION_TOKEN_REUSED_ERROR }
  }
  const existing = await prisma.pettyCashSession.findUnique({ where: { id: sessionId } })
  if (!existing) return { error: "Session not found" }
  // Guard errors re-check the token (orReplay): a twin may have committed and the
  // session closed / period locked since the first lookup (#563).
  if (existing.status === "CLOSED") return orReplay({ error: "Session is closed" })
  const sessionDate = sessionDateFromTitle(existing.title)
  if (!sessionDate) return { error: "Invalid session date" }
  const lockError = await assertUnlocked(sessionDate)
  if (lockError) return orReplay({ error: lockError })
  const account = await validateAccount(parsed.data.accountId, "INCOME")
  if (!account) return { error: "Invalid account" }
  const fundError = await validateReceiptFund(parsed.data.fundId)
  if (fundError) return { error: fundError }
  const donorError = await validateReceiptDonor(parsed.data.personId)
  if (donorError) return { error: donorError }
  const serviceTypeError = await validateReceiptServiceType(parsed.data.serviceTypeId)
  if (serviceTypeError) return { error: serviceTypeError }
  const dupWarning = await findDuplicateReceiptWarning(sessionId, sessionDate, parsed.data)
  // A concurrent twin of this very submit may have committed the row that
  // tripped the warning — orReplay re-checks the token so the twin redirects instead.
  if (dupWarning) return orReplay({ error: dupWarning, duplicateWarning: true })

  // Resolved once, not per row — mirrors the xferAccountId pattern in
  // pettyCashTransfer.ts.
  const cashAccount = await getCashAccount()

  try {
    // Account re-check + write + audit share one Serializable transaction so a
    // concurrent retype can't land between them, and the entry can never commit
    // without its "created" audit row (so a replay never needs to backfill one, #563).
    const result = await serializableWrite<{ error: string } | { id: number } | { replay: true }>(async (tx) => {
      // Lock order: shared accounting advisory lock first, before any row lock or session-row write, so this
      // write and setAccountingLockDate (exclusive) never wait on each other in a cycle (AUD-3-08).
      await holdAccountingLock(tx, "shared")
      // Token re-check inside the tx: a twin submit may have committed since the
      // pre-check (serializableWrite's P2034 retry lands here and sees it).
      if (token) {
        const { state } = await receiptTokenState(tx, token, sub)
        if (state === "replay") return { replay: true }
        if (state === "reused") return { error: SUBMISSION_TOKEN_REUSED_ERROR }
      }
      // Re-assert OPEN inside the tx — a concurrent close between the check
      // above and this write must not post into a closed session.
      await assertSessionOpenTx(tx, sessionId)
      // Period-lock re-check inside the write (AUD-3-08): a lock set after the pre-check must still block it.
      const txLockError = await assertUnlockedTx(tx, sessionDate)
      if (txLockError) return { error: txLockError }
      const fresh = await accountMatches(tx, parsed.data.accountId, "INCOME")
      if (!fresh) return { error: "Invalid account" }
      const id = await createReceiptEntry(tx, {
        sessionId, date: sessionDate, accountId: parsed.data.accountId, accountName: fresh.name,
        amount: parsed.data.amount, personId: parsed.data.personId, serviceTypeId: parsed.data.serviceTypeId,
        notes: parsed.data.notes, sessionTitle: existing.title, fundId: parsed.data.fundId,
        cashAccountId: cashAccount?.id ?? null, submissionToken: token,
      })
      await logPettyCashEntryAuditTx(tx, actorId(session), "Receipt", "CREATED", id, parsed.data, sessionId)
      return { id }
    }, PETTY_CASH_BUSY, PETTY_CASH_GONE)
    if ("replay" in result) return replayDone()
    if ("error" in result) return result
  } catch (e) {
    return resolveCreateWriteError(e, "createReceipt", token, () => receiptTokenState(prisma, token!, sub), replayDone)
  }
  revalidatePettyCashPaths(sessionId)
  redirect(`/accounting/petty-cash/sessions/${sessionId}`)
}

// Loads the receipt (with its session + mirror-reconciled state) and runs the
// open/reconciled/dated/lock checks shared by updateReceipt's setup — bundled
// so the caller sees one guard clause instead of five.
async function loadEditableReceipt(id: number) {
  const receipt = await prisma.pettyCashReceipt.findUnique({
    where: { id },
    include: {
      session: { select: { id: true, status: true, title: true } },
      transaction: { select: { id: true, reconciled: true } },
    },
  })
  if (!receipt) return { error: "Receipt not found" }
  if (receipt.session.status === "CLOSED") return { error: "Cannot edit in closed session" }
  // Editing an entry whose mirror ledger row is reconciled would silently
  // un-balance a reconciled period — the same class of bug closed for the
  // direct transaction route. Force an un-reconcile first.
  if (receipt.transaction?.reconciled) return { error: RECONCILED_EDIT_ERROR }
  const sessionDate = sessionDateFromTitle(receipt.session.title)
  if (!sessionDate) return { error: "Invalid session date" }
  const lockError = await assertUnlocked(sessionDate)
  if (lockError) return { error: lockError }
  return { receipt, sessionDate }
}

// personId === undefined means the field was left unset — nothing to validate.
// Otherwise the id must resolve to an active (non-archived) Person.
async function validateReceiptDonor(personId: number | undefined): Promise<string | null> {
  if (personId === undefined) return null
  const person = await prisma.person.findUnique({ where: { id: personId, archivedAt: null }, select: { id: true } })
  return person ? null : "Person not found"
}

// serviceTypeId === undefined means the field was left unset — nothing to
// validate. Otherwise the id must resolve to an active ServiceType.
async function validateReceiptServiceType(serviceTypeId: number | undefined): Promise<string | null> {
  if (serviceTypeId === undefined) return null
  const st = await prisma.serviceType.findUnique({ where: { id: serviceTypeId }, select: { isActive: true } })
  return st?.isActive ? null : "Invalid service type"
}

/**
 * Validate the account/fund/donor/service-type references of an edited receipt.
 * Returns the first error message, or null when all are valid.
 */
async function validateEditRefs(data: {
  accountId: number
  fundId?: number | null
  personId?: number
  serviceTypeId?: number
}): Promise<string | null> {
  // allowInactive: editing a historical entry — an account or fund deactivated
  // after the fact must remain valid.
  if (!(await validateAccount(data.accountId, "INCOME", { allowInactive: true }))) return "Invalid account"
  if (data.fundId != null && !(await validateFund(data.fundId, { allowInactive: true })))
    return "Invalid fund"
  const donorError = await validateReceiptDonor(data.personId)
  if (donorError) return donorError
  return validateReceiptServiceType(data.serviceTypeId)
}

/** Edit a petty cash receipt. ADMIN/PASTOR only. */
export async function updateReceipt(
  id: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const session = await auth()
  // canAccessAccounting (ADMIN|PASTOR), matching createReceipt. Any editor may correct any
  // entry in an OPEN session — petty-cash sessions are collaborative and both
  // roles are fully-trusted staff; there is deliberately no per-entry ownership
  // (every edit is audited and closed sessions are locked). Delete stays
  // ADMIN-only. By-design, not an IDOR (//AUDIT-033).
  if (!canAccessAccounting(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("pettyCash")
  if (off) return off
  const loaded = await loadEditableReceipt(id)
  if (loaded.error !== undefined) return { error: loaded.error }
  const { receipt, sessionDate } = loaded
  const parsed = ReceiptSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const refError = await validateEditRefs(parsed.data)
  if (refError) return { error: refError }
  // confirmDuplicate/confirmNegative are form-only flags, not columns —
  // strip them before spreading, or Prisma rejects the whole update.
  const { confirmDuplicate: _confirmDuplicate, confirmNegative: _confirmNegative, ...receiptData } = parsed.data
  // Resolved once, not per row — see createReceipt above.
  const cashAccount = await getCashAccount()
  try {
    // Account re-check + write share one Serializable transaction (see createReceipt).
    const result = await serializableWrite<{ error: string; negativeBalanceWarning?: boolean } | null>(async (tx) => {
      // Lock order: shared accounting advisory lock first, before any row lock or session-row write, so this
      // write and setAccountingLockDate (exclusive) never wait on each other in a cycle (AUD-3-08).
      await holdAccountingLock(tx, "shared")
      // Re-assert OPEN inside the tx — a concurrent close must not let an edit
      // land in a now-closed session.
      await assertSessionOpenTx(tx, receipt.sessionId, "Cannot edit in closed session")
      // In-tx re-checks (AUD-3-08): a lock change or reconcile after the pre-checks must still block the edit.
      // The mirror row lock (FOR UPDATE) holds off a reconcile until this edit commits.
      const txLockError = await assertUnlockedTx(tx, sessionDate)
      if (txLockError) return { error: txLockError }
      await assertMirrorNotReconciledTx(tx, receipt.transaction?.id, RECONCILED_EDIT_ERROR)
      const fresh = await accountMatches(tx, parsed.data.accountId, "INCOME", { allowInactive: true })
      if (!fresh) return { error: "Invalid account" }
      // Negative-float warning on edit (AUD-3-04), the same soft confirm as an expense. Read on THIS
      // Serializable tx so the figure matches the write; only a reduction can newly overdraw.
      if (!parsed.data.confirmNegative) {
        const snap = await readFloatSnapshotTx(tx, receipt.sessionId)
        const oldCents = snap?.receiptCents(id) ?? null
        // Compare to the in-tx amount, not the stale pre-tx read: a concurrent edit may have changed it.
        if (snap && oldCents !== null && toCents(parsed.data.amount) < oldCents) {
          const afterCents = snap.balanceCents - oldCents + toCents(parsed.data.amount)
          if (afterCents < 0)
            return { error: reduceReceiptWarning(parsed.data.amount, afterCents), negativeBalanceWarning: true }
        }
      }
      await tx.pettyCashReceipt.update({
      where: { id },
      data: {
        ...receiptData,
        date: sessionDate,
        // undefined would keep the old value — map to null so cleared fields clear
        personId: parsed.data.personId ?? null,
        serviceTypeId: parsed.data.serviceTypeId ?? null,
        // notes can carry a donor name — encrypt at rest
        notes: parsed.data.notes ? encrypt(parsed.data.notes) : null,
        fundId: parsed.data.fundId,
      },
    })
    // Resolve the (possibly just-changed) donor's family so the mirror's
    // personId/familyId/isGiving stay in lockstep with the receipt — an edit
    // that changes the donor used to leave these three stale on the ledger
    // row, misstating the per-family Giving Summary. Mirrors
    // createReceiptEntry's resolution (pettyCashEntry.ts).
    const family = parsed.data.personId
      ? await tx.person.findUnique({ where: { id: parsed.data.personId }, select: { familyId: true } })
      : null
    // updateMany: pre- receipts have no mirrored ledger row — must not throw
    // reconciled: false — never rewrite a reconciled mirror; a mirror read above that now matches nothing rolls the edit back.
    const mirror = await tx.transaction.updateMany({
      where: { pettyCashReceiptId: id, reconciled: false },
      data: {
        date: sessionDate,
        amount: parsed.data.amount,
        accountId: parsed.data.accountId,
        description: encrypt(fresh.name),
        // Re-assert invariants on the mirror so an edit can't drift it off a
        // petty-cash INCOME row.
        type: "INCOME",
        paymentAccountId: cashAccount?.id ?? null,
        fundId: parsed.data.fundId,
        // no donor (or a donor with no family) clears both FKs and
        // isGiving — never left at their pre-edit values.
        personId: parsed.data.personId ?? null,
        familyId: family?.familyId ?? null,
        isGiving: !!family?.familyId,
      },
    })
    if (receipt.transaction && mirror.count === 0) throw new SessionClosedError(RECONCILED_EDIT_ERROR)
    await logPettyCashEntryAuditTx(tx, actorId(session), "Receipt", "UPDATED", id, parsed.data, receipt.sessionId)
    return null
    }, PETTY_CASH_BUSY, PETTY_CASH_GONE)
    if (result) return result
  } catch (e) {
    if (e instanceof SessionClosedError) return { error: e.message }
    if (e instanceof AuditWriteError) return auditFailed(e, "updateReceipt")
    throw e
  }
  revalidatePettyCashPaths(receipt.sessionId)
  redirect(`/accounting/petty-cash/sessions/${receipt.sessionId}`)
}

/**
 * Soft-warning text when reducing a receipt would drive the float negative.
 * @param amount the submitted (reduced) receipt amount
 * @param afterCents running balance after the edit, in cents (negative)
 */
function reduceReceiptWarning(amount: string, afterCents: number): string {
  return `Reducing this receipt to ${amount} would make the float negative (running balance ${(afterCents / 100).toFixed(2)}). Submit again to record it anyway.`
}

/**
 * Delete a petty cash receipt. ADMIN only. Removing a receipt lowers the cash on hand, so when it
 * would leave the session float negative the first call returns a soft warning
 * (`negativeBalanceWarning`); the caller repeats with `confirmNegative = true` to delete anyway.
 * @param id receipt to delete
 * @param confirmNegative true once the user has accepted the negative-float warning
 */
export async function deleteReceipt(id: number, confirmNegative = false): Promise<ActionResult> {
  const session = await auth()
  if (!isAdmin(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("pettyCash")
  if (off) return off
  const receipt = await prisma.pettyCashReceipt.findUnique({
    where: { id },
    include: { session: { select: { id: true, status: true, title: true } }, transaction: { select: { id: true, reconciled: true } } },
  })
  if (!receipt) return { error: "Receipt not found" }
  if (receipt.session.status === "CLOSED") return { error: "Cannot delete from closed session" }
  if (receipt.transaction?.reconciled) return { error: RECONCILED_DELETE_ERROR }
  // Fail closed: an unparseable title must not skip the period-lock check.
  const receiptSessionDate = sessionDateFromTitle(receipt.session.title)
  if (!receiptSessionDate) return { error: "Invalid session date" }
  const lockError = await assertUnlocked(receiptSessionDate)
  if (lockError) return { error: lockError }
  // ATO retention: same fixed 7-year floor as deleteTransaction —
  // independent of the admin-configurable period lock above.
  if (receipt.date >= retentionFloor()) return { error: retentionError(receipt.date) }
  const userId = actorId(session)
  // Re-assert OPEN + not-reconciled INSIDE the delete transaction: the
  // checks above run outside any tx, so a concurrent closeSession / reconcile
  // landing in the gap would otherwise let the delete drift a closed session's
  // frozen variance or un-balance a reconciled period — the race already
  // closed for create/update, left open for delete.
  try {
    await prisma.$transaction(async (tx) => {
      // Lock order: shared accounting advisory lock first, before any row lock or session-row write, so this
      // write and setAccountingLockDate (exclusive) never wait on each other in a cycle (AUD-3-08).
      await holdAccountingLock(tx, "shared")
      await assertSessionOpenTx(tx, receipt.session.id, "Cannot delete from closed session")
      // Period-lock re-check inside the delete (AUD-3-08): a lock set after the pre-check must still block it.
      const txLockError = await assertUnlockedTx(tx, receiptSessionDate)
      if (txLockError) throw new SessionClosedError(txLockError)
      // Audit metadata comes from the row as read INSIDE the tx (not the pre-read), so a
      // concurrent edit between the two can't leave the DELETED row describing stale values.
      const row = await tx.pettyCashReceipt.findUnique({
        where: { id },
        select: { amount: true, accountId: true, sessionId: true, transaction: { select: { id: true, reconciled: true } } },
      })
      if (!row) throw new SessionClosedError("Receipt not found")
      // Negative-float soft confirm, read on this tx so it matches the delete that follows.
      if (confirmNegative !== true) {
        const snap = await readFloatSnapshotTx(tx, row.sessionId)
        if (snap && snap.balanceCents - toCents(row.amount) < 0)
          throw new NegativeFloatError(
            `Deleting this receipt would make the float negative (running balance ${((snap.balanceCents - toCents(row.amount)) / 100).toFixed(2)}). Delete again to remove it anyway.`,
          )
      }
      // Locked re-check: a reconcile must not commit between this check and the cascade delete.
      await assertMirrorNotReconciledTx(tx, row.transaction?.id)
      await tx.pettyCashReceipt.delete({ where: { id } })
      await logPettyCashEntryDeletedAuditTx(tx, userId, "Receipt", id, row)
    })
  } catch (e) {
    if (e instanceof NegativeFloatError) return { error: e.message, negativeBalanceWarning: true }
    if (e instanceof SessionClosedError) return { error: e.message }
    if (e instanceof AuditWriteError) return auditFailed(e, "deleteReceipt")
    // Plain (non-retrying) tx: a write conflict/deadlock (P2034, which logAuditGuardedTx
    // passes through for serializableWrite) is a "try again", not a 500.
    if (isP2034(e)) return PETTY_CASH_BUSY
    throw e
  }
  revalidatePettyCashPaths(receipt.sessionId)
}
