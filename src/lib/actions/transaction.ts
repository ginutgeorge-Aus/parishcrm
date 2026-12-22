"use server"

import { isReversalPairRow } from "@/lib/reversalPair"
import { auth } from "@/auth"
import { z } from "zod"
import { requireRole } from "@/lib/requireRole"
import { actorId } from "@/lib/actor"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting, isAdmin } from "@/lib/roleGuard"
import { encrypt, safeDecrypt } from "@/lib/crypto"
import { logAuditTx } from "@/lib/audit"
import { AuditWriteError, auditWriteFailedResult, logAuditGuardedTx } from "@/lib/auditGuard"
import { assertUnlocked, assertUnlockedTx } from "@/lib/accountingLock"
import { toCents } from "@/lib/formatting"
import { xferOutRef } from "@/lib/xferRefs"
import { utcYmd, sydneyToday } from "@/lib/dates"
import { parseOptimisticUpdatedAt, hasEncryptedFieldMatch, isValidPgId } from "@/lib/validation"
import { retentionFloor, retentionError } from "@/lib/retention"
import { validateFund } from "./fund"
import { TransactionSchema, validateParties } from "./transactionValidation"
import { transactionListHref } from "@/lib/transactionFilters"
import { serializableWrite } from "@/lib/serializableWrite"
import { accountMatches } from "@/lib/accountMatches"
import { XFER_CODE } from "@/lib/xferAccount"
import type { ActionResult } from "./types"
import { assertFeature, featureGuard } from "@/lib/featureFlags"

const BUSY = { error: "Couldn't save the transaction. Try again." }
/** Delete-specific: a conflict while deleting is not a failed "save". */
const DELETE_BUSY = { error: "Couldn't delete the transaction because it was being changed at the same time. Try again." }
/** Delete-specific: an FK violation on delete means another record still points at this row. */
const DELETE_REFERENCED = { error: "Can't delete this transaction because other records still reference it." }
const GONE = { error: "A fund, payment account, family or person on this transaction was just removed. Reload and try again." }

// Report pages cache transaction-derived figures, so every transaction
// mutation must invalidate them too — not just the list/index paths.
const ACCOUNTING_REPORT_PATHS = [
  "/accounting/reports/pl",
  "/accounting/reports/balance-sheet",
  "/accounting/reports/budget-vs-actual",
  "/accounting/reports/funds",
]
function revalidateReports() {
  for (const p of ACCOUNTING_REPORT_PATHS) revalidatePath(p)
}

// Likely-duplicate candidate scan is bounded to a small number of rows —
// legitimate matches on date+amount+account+paymentAccount+family should never
// number more than a handful, so this just bounds the safeDecrypt loop against
// a pathological number of coincidental matches.
const DUPLICATE_CANDIDATE_CAP = 20

/**
 * Shared with pettyCash.ts (receipt/expense account validation) — returns the account's name
 * (needed for entry records there) on success, or null if the account doesn't exist, is inactive,
 * or doesn't match the expected type. ADMIN/PASTOR only.
 */
export async function validateAccount(
  accountId: number,
  type: "INCOME" | "EXPENSE",
  options?: { allowInactive?: boolean }
): Promise<{ name: string } | null> {
  // Exported from a "use server" module ⇒ a directly callable server action, so
  // gate it like every other read helper (invariant). All internal callers
  // (createTransaction/updateTransaction, petty-cash receipt/expense) are already
  // canAccessAccounting-gated, so this only blocks direct unauthenticated calls.
  const session = await auth()
  if (!canAccessAccounting(session?.user?.role)) return null
  await assertFeature("accounting")
  return accountMatches(prisma, accountId, type, options)
}

// Manual transaction create/edit may only post against a BANK-kind payment
// account — CASH-kind (petty cash) ledger rows are created only by the
// petty-cash actions, which are mirrored/FK-linked to a PettyCashSession; a
// manual entry against the cash account would be invisible to any session yet
// counted in petty-cash report aggregates.
async function validatePaymentAccount(
  paymentAccountId: number,
  options?: { allowInactive?: boolean }
): Promise<boolean> {
  const account = await prisma.paymentAccount.findUnique({
    where: { id: paymentAccountId },
    select: { kind: true, isActive: true },
  })
  if (account?.kind !== "BANK") return false
  if (!options?.allowInactive && !account.isActive) return false
  return true
}

/** Create a transaction. ADMIN/PASTOR only. */
export async function createTransaction(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("accounting")
  if (off) return off

  const parsed = TransactionSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const lockError = await assertUnlocked(parsed.data.date)
  if (lockError) return { error: lockError }

  if (!(await validateAccount(parsed.data.accountId, parsed.data.type)))
    return { error: "Invalid category" }

  if (!(await validatePaymentAccount(parsed.data.paymentAccountId)))
    return { error: "Invalid payment account" }

  if (parsed.data.fundId != null && !(await validateFund(parsed.data.fundId)))
    return { error: "Invalid fund" }

  // reconciled is stripped out of `rest` — a manual create/edit must
  // never flip it. Reconciling only happens via the dedicated toggleReconciled/
  // reconcileMany paths, which enforce the ownership + balance-guard checks and
  // emit TRANSACTION_RECONCILED, neither of which this form-driven write does.
  const { familyId, personId, confirmDuplicate, reconciled: _reconciled, ...rest } = parsed.data
  const partyError = await validateParties(familyId, personId)
  if (partyError) return { error: partyError }

  // Likely-duplicate guard: bank imports are protected by the unique
  // `bankRef`, but a manually-keyed transaction has no such guard — re-keying
  // the same Sunday offering or double-submitting an expense silently doubles
  // the ledger. Warn (don't hard-block) on an existing row matching date +
  // amount + account + payment account + family + description; the form
  // resubmits with confirmDuplicate to post it anyway.
  //
  // paymentAccount and familyId are included so a same-day,
  // same-amount entry to a *different* bank account (e.g. ANZ_CHURCH vs
  // ANZ_TITHE) or from a *different* family no longer false-warns just
  // because the category and description happen to coincide.
  if (!confirmDuplicate) {
    const candidates = (await prisma.transaction.findMany({
      where: {
        date: rest.date,
        amount: rest.amount,
        accountId: rest.accountId,
        paymentAccountId: rest.paymentAccountId,
        familyId,
      },
      select: { description: true },
      take: DUPLICATE_CANDIDATE_CAP,
    })) ?? []
    // safeDecrypt (not decrypt) — a corrupt/unrotated-key candidate row must
    // not throw and block this create; it just fails to match.
    const isDuplicate = hasEncryptedFieldMatch(candidates, [["description", rest.description]], safeDecrypt)
    if (isDuplicate) {
      return {
        error: "Possible duplicate: a transaction with the same date, amount, category, and description already exists. Submit again to post it anyway.",
        duplicateWarning: true,
      }
    }
  }

  const isGiving = !!familyId
  // Re-check the account and insert in one Serializable transaction: the check above runs outside it, so a
  // concurrent updateAccount retype (which counts transactions under Serializable) could otherwise commit in
  // between and leave this row on an account of the wrong type. See serializableWrite.
  const result = await serializableWrite<{ error: string } | { created: { id: number } }>(async (tx) => {
    // Re-check the period lock inside the write (AUD-3-08): a lock set after the pre-check must still block it.
    const txLockError = await assertUnlockedTx(tx, rest.date)
    if (txLockError) return { error: txLockError }
    if (!(await accountMatches(tx, rest.accountId, rest.type))) return { error: "Invalid category" }
    const created = await tx.transaction.create({
      data: {
        ...rest,
        description: encrypt(rest.description),
        // notes can carry PII free-text — encrypt at rest. `...rest` spread
        // it in plaintext above; this override re-keys it. Read paths use safeDecrypt.
        notes: rest.notes ? encrypt(rest.notes) : null,
        // reference is a free-text cheque/envelope note — encrypted at rest like notes.
        reference: rest.reference ? encrypt(rest.reference) : null,
        isGiving,
        familyId,
        personId,
      },
    })
    // Audit row commits (or rolls back) with the transaction row.
    await logAuditTx(tx, gate.actor, "TRANSACTION_CREATED", "Transaction", created.id, {
      amount: parsed.data.amount,
      type: parsed.data.type,
      accountId: parsed.data.accountId,
    })
    return { created }
  }, BUSY, GONE)
  if (!("created" in result)) return result
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidateReports()
  redirect("/accounting/transactions")
}

const INVOICE_LINKED_ERROR = "This transaction is the payment for an invoice. Unmark the invoice as paid first, then change or delete it."

/** True when an edit would change what a linked invoice payment records (amount, type, day, account or fund). */
function invoicePaymentChanged(
  existing: { amount: { toString(): string }; type: string; date: Date; accountId: number; fundId: number | null },
  next: { amount: string; type: string; date: Date; accountId: number; fundId?: number | null },
): boolean {
  return adoptionFieldsChanged(existing, next) || existing.fundId !== (next.fundId ?? null)
}

/**
 * True when an edit changes what a petty cash transfer's adoption of this deposit's
 * XFER_OUT leg depends on: amount, day, type or category. Fund is irrelevant to it.
 */
function adoptionFieldsChanged(
  existing: { amount: { toString(): string }; type: string; date: Date; accountId: number },
  next: { amount: string; type: string; date: Date; accountId: number },
): boolean {
  return toCents(existing.amount) !== toCents(next.amount) || existing.type !== next.type || utcYmd(existing.date) !== utcYmd(next.date)
    || existing.accountId !== next.accountId
}

const PETTY_CASH_EDIT_ERROR = "Petty cash transactions cannot be edited here — edit via the petty cash session"
const RECONCILED_EDIT_ERROR = "This transaction is reconciled. Un-reconcile it on the Reconciliation page before editing."
const RECONCILED_DELETE_ERROR = "This transaction is reconciled. Un-reconcile it on the Reconciliation page before deleting."
// Covers both invoice-unmark and manual reversal pairs; the "invoice reversal" wording is pinned by existing tests.
const REVERSAL_PAIR_ERROR = "This transaction is part of an invoice reversal and cannot be edited or deleted."
const DEPOSIT_LINKED_ERROR = "This imported deposit is linked to a petty cash transfer. Delete the transfer first."

/**
 * True when the bank-import XFER_OUT leg paired with the deposit `bankRef` has been
 * adopted by a petty cash transfer. Pass the transaction client to read inside a tx.
 */
async function depositLinkedToTransfer(
  db: { transaction: { findUnique: typeof prisma.transaction.findUnique } },
  bankRef: string,
): Promise<boolean> {
  const leg = await db.transaction.findUnique({
    where: { bankRef: xferOutRef(bankRef) },
    select: { pettyCashTransferId: true },
  })
  return leg?.pettyCashTransferId != null
}

/** Update a transaction. ADMIN/PASTOR only. */
export async function updateTransaction(
  id: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("accounting")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }

  const existing = await prisma.transaction.findUnique({
    where: { id },
    select: {
      id: true, date: true, reconciled: true, familyId: true, personId: true, pettyCashReceiptId: true, pettyCashExpenseId: true, pettyCashTransferId: true,
      invoiceId: true, amount: true, type: true, accountId: true, fundId: true, bankRef: true,
    },
  })
  if (!existing) return { error: "Not found" }
  if (existing.pettyCashReceiptId != null || existing.pettyCashExpenseId != null || existing.pettyCashTransferId != null)
    return { error: PETTY_CASH_EDIT_ERROR }
  // Editing a reconciled row would silently un-balance a period that was marked
  // reconciled while leaving every row still flagged reconciled. Force a
  // deliberate re-open via the reconciliation page's un-reconcile toggle first.
  if (existing.reconciled)
    return { error: RECONCILED_EDIT_ERROR }
  // Either half of an invoice-unmark reversal pair is immutable: changing one alone double counts the invoice income.
  if (await isReversalPairRow(prisma, id)) return { error: REVERSAL_PAIR_ERROR }

  const lockError = await assertUnlocked(existing.date)
  if (lockError) return { error: lockError }

  const parsed = TransactionSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  // Lock-check the SUBMITTED date too, not only the stored one: otherwise
  // a txn currently in an unlocked period can be re-dated into a locked period,
  // silently mutating already-closed books.
  const newDateLockError = await assertUnlocked(parsed.data.date)
  if (newDateLockError) return { error: newDateLockError }

  // An invoice payment must keep matching its invoice (amount, date = paid date, account/fund it was posted to);
  // description/notes/party edits are fine.
  if (existing.invoiceId != null && invoicePaymentChanged(existing, parsed.data))
    return { error: INVOICE_LINKED_ERROR }

  // allowInactive: this is an edit of a possibly-historical row — an account
  // deactivated after the fact must remain valid so the row stays editable and
  // keeps its original category, mirroring the fund guard below.
  if (!(await validateAccount(parsed.data.accountId, parsed.data.type, { allowInactive: true })))
    return { error: "Invalid category" }

  // allowInactive: this is an edit of a possibly-historical row — a payment
  // account deactivated after the fact must remain valid so the row stays
  // editable and keeps its original account (mirrors the category guard above).
  if (!(await validatePaymentAccount(parsed.data.paymentAccountId, { allowInactive: true })))
    return { error: "Invalid payment account" }

  // allowInactive: this is an edit of a possibly-historical row — a fund
  // deactivated after the fact must remain valid.
  if (parsed.data.fundId != null && !(await validateFund(parsed.data.fundId, { allowInactive: true })))
    return { error: "Invalid fund" }

  // confirmDuplicate is a form-only flag, not a Transaction column — exclude it
  // from `rest` or it gets spread into the Prisma update and rejects it.
  // reconciled is also stripped — the edit form's "Reconciled" checkbox
  // must not be able to flip it via this path (see createTransaction above);
  // the row is guaranteed unreconciled here anyway (blocked above if reconciled).
  const { familyId, personId, confirmDuplicate: _confirmDuplicate, reconciled: _reconciled, ...rest } = parsed.data
  const partyError = await validateParties(familyId, personId, { familyId: existing.familyId, personId: existing.personId })
  if (partyError) return { error: partyError }
  const isGiving = !!familyId

  // Optimistic concurrency: the edit form submits the row's last-seen
  // updatedAt. Guard the write on it so two admins editing the same transaction
  // can't silently clobber each other — the second save matches 0 rows and is
  // told to reload. A missing/invalid token falls back to an id-only update
  // (older cached form) — no worse than the prior last-write-wins behaviour.
  //
  // invoiceId is part of the predicate too: markInvoicePaid links a row by writing invoiceId, so if it lands
  // between the read above and this write, the row no longer matches (0 rows -> conflict) and the edit cannot
  // overwrite a just-linked payment's amount/date/type/account/fund. Even with no updatedAt token the link
  // wins; and if the row was unlinked meanwhile (invoiceId changed non-null -> null) the edit also conflicts.
  //
  // The account re-check and the write share one Serializable transaction, as in createTransaction, so a
  // concurrent retype of the (possibly newly chosen) account can't commit between them.
  const seenAt = parseOptimisticUpdatedAt(formData)
  const result = await serializableWrite<{ error: string } | { count: number }>(async (tx) => {
    if (!(await accountMatches(tx, rest.accountId, rest.type, { allowInactive: true }))) return { error: "Invalid category" }
    // An imported deposit whose cash-out leg a petty cash transfer adopted must keep
    // matching it (amount, date, type, category). Read in-tx so a concurrent adoption can't slip past.
    // The change test uses the row as read in this tx, not the pre-read, so a concurrent edit can't make it stale.
    const current = await tx.transaction.findUnique({
      where: { id },
      select: { date: true, amount: true, type: true, accountId: true, bankRef: true, pettyCashTransferId: true, reconciled: true },
    })
    if (!current) return { error: "Not found" }
    // In-tx re-checks (AUD-3-08): a reconcile or lock change after the pre-checks must still block
    // the edit. Both the stored and the submitted date are checked, as outside the transaction.
    if (current.reconciled) return { error: RECONCILED_EDIT_ERROR }
    const txLockError = await assertUnlockedTx(tx, current.date) ?? await assertUnlockedTx(tx, parsed.data.date)
    if (txLockError) return { error: txLockError }
    // The internal-transfer account is a clearing account: rows may stay on it but nothing may be moved onto it.
    if (rest.accountId !== current.accountId) {
      const target = await tx.account.findUnique({ where: { id: rest.accountId }, select: { code: true } })
      if (target?.code === XFER_CODE) return { error: "Transactions cannot be moved onto the internal transfer account" }
    }
    // A petty cash link that landed after the pre-read (incl. an adopted XFER_OUT leg) blocks the edit: such rows are edited via the session.
    if (current.pettyCashTransferId != null) return { error: PETTY_CASH_EDIT_ERROR }
    if (current.bankRef && adoptionFieldsChanged(current, parsed.data) && (await depositLinkedToTransfer(tx, current.bankRef)))
      return { error: DEPOSIT_LINKED_ERROR }
    const updated = await tx.transaction.updateMany({
      // reconciled: false — a reconcile committed after the in-tx read above matches 0 rows (conflict).
      where: { id, invoiceId: existing.invoiceId, reconciled: false, ...(seenAt ? { updatedAt: seenAt } : {}) },
      data: {
        ...rest,
        description: encrypt(rest.description),
        // notes can carry PII free-text — encrypt at rest. `...rest` spread
        // it in plaintext above; this override re-keys it. Read paths use safeDecrypt.
        notes: rest.notes ? encrypt(rest.notes) : null,
        // reference is a free-text cheque/envelope note — encrypted at rest like notes.
        reference: rest.reference ? encrypt(rest.reference) : null,
        isGiving,
        familyId,
        personId,
      },
    })
    // Audit row commits with the update; skipped when the optimistic guard matched nothing.
    if (updated.count > 0) {
      // Moved off its account: an import-matched deposit leaving XFER must release the transfer's
      // link (its bankRef is only on the transfer, so the adoption guard above can't see it).
      if (current.bankRef && rest.accountId !== current.accountId) {
        await tx.pettyCashTransfer.updateMany({
          where: { linkedDepositBankRef: current.bankRef },
          data: { linkedDepositBankRef: null },
        })
      }
      await logAuditTx(tx, gate.actor, "TRANSACTION_UPDATED", "Transaction", id, {
        amount: parsed.data.amount,
        type: parsed.data.type,
        accountId: parsed.data.accountId,
      })
    }
    return updated
  }, BUSY, GONE)
  if ("error" in result) return result
  if (result.count === 0) {
    return {
      error: "This transaction was changed by someone else since you opened it. Reload the page and reapply your edit.",
    }
  }
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidateReports()
  // Return to the filtered list the edit was opened from. `back` is
  // client-supplied, so it is re-sanitised to an allow-listed query on the
  // fixed list path (never an open redirect).
  const back = formData.get("back")
  redirect(transactionListHref(typeof back === "string" ? back : null))
}

/**
 * Delete a transaction. ADMIN only. Deleting an imported petty-cash deposit also clears
 * the session-transfer link it claimed (AUD-3-12).
 */
export async function deleteTransaction(id: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("accounting")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }

  const existing = await prisma.transaction.findUnique({
    where: { id },
    select: { id: true, date: true, reconciled: true, familyId: true, personId: true, pettyCashReceiptId: true, pettyCashExpenseId: true, pettyCashTransferId: true, amount: true, type: true, accountId: true, invoiceId: true, bankRef: true },
  })
  if (!existing) return { error: "Not found" }
  if (existing.pettyCashReceiptId != null || existing.pettyCashExpenseId != null || existing.pettyCashTransferId != null)
    return { error: "Petty cash transactions cannot be deleted here — delete via the petty cash session" }
  if (existing.invoiceId != null) return { error: INVOICE_LINKED_ERROR }
  // Deleting a reconciled row silently un-balances a reconciled period —
  // require a deliberate un-reconcile on the Reconciliation page first.
  if (existing.reconciled)
    return { error: RECONCILED_DELETE_ERROR }
  // Deleting one half of an invoice-unmark reversal pair would leave the other half unmatched.
  if (await isReversalPairRow(prisma, id)) return { error: REVERSAL_PAIR_ERROR }

  const lockError = await assertUnlocked(existing.date)
  if (lockError) return { error: lockError }

  if (existing.date >= retentionFloor()) return { error: retentionError(existing.date) }

  // invoiceId: null in the predicate orders this against markInvoicePaid's link write (which also matches
  // invoiceId: null): whichever commits first wins. If the link lands after the read above, this delete matches
  // 0 rows and conflicts instead of removing a just-linked payment (which would leave the invoice PAID with none);
  // if the delete commits first, the link's own guarded write matches 0 rows and rolls the PAID flip back.
  // The paired-leg check and the delete share one Serializable transaction so a concurrent
  // createTransfer adoption of this deposit's XFER_OUT leg can't commit between them. Rows
  // without a bankRef have no paired leg, so skip that query.
  let result: { error: string } | { count: number }
  try {
    result = await serializableWrite<{ error: string } | { count: number }>(async (tx) => {
      // Eligibility comes from the row as read in this tx (not the pre-read). Only an imported deposit (INCOME
      // on the XFER account with a bankRef) can have an adoptable leg; any bankRef, including an XFER_OUT_-prefixed
      // one, can pair with a leg, so no prefix exclusion. Every other row skips the lookup.
      const row = await tx.transaction.findUnique({
        where: { id },
        select: { type: true, amount: true, accountId: true, bankRef: true, date: true, reconciled: true, account: { select: { code: true } } },
      })
      // In-tx re-checks (AUD-3-08): a reconcile or lock change after the pre-checks must still block the delete.
      if (row?.reconciled) return { error: RECONCILED_DELETE_ERROR }
      const txLockError = row ? await assertUnlockedTx(tx, row.date) : null
      if (txLockError) return { error: txLockError }
      if (row?.bankRef && row.type === "INCOME" && row.account?.code === "XFER" && (await depositLinkedToTransfer(tx, row.bankRef)))
        return { error: DEPOSIT_LINKED_ERROR }
      // Petty cash links are in the predicate too: createTransfer adoption links an existing leg after the
      // pre-read above, so a link landing in between matches 0 rows (conflict) instead of orphaning the transfer.
      const deleted = await tx.transaction.deleteMany({
        where: { id, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, reconciled: false },
      })
      // AUD-3-12: a deposit that bank import matched to a session transfer marked the transfer
      // linkedDepositBankRef = the deposit's stored bankRef (the same hashed string, so exact match
      // suffices). Clear it with the delete so the transfer is free for the next import again.
      if (deleted.count > 0 && row?.bankRef && row.type === "INCOME" && row.account?.code === "XFER")
        await tx.pettyCashTransfer.updateMany({
          where: { linkedDepositBankRef: row.bankRef },
          data: { linkedDepositBankRef: null },
        })
      // Audit in the same tx so a failed audit write rolls the delete back.
      // Metadata is from the row read in this tx, not the pre-read, so it can't be stale.
      if (deleted.count > 0 && row)
        await logAuditGuardedTx(tx, gate.actor, "TRANSACTION_DELETED", "Transaction", id, {
          amount: Number(row.amount),
          type: row.type,
          accountId: row.accountId,
        })
      return deleted
    }, DELETE_BUSY, DELETE_REFERENCED)
  } catch (e) {
    // Audit insert failed (delete rolled back): report it, don't let it read as DELETE_REFERENCED.
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "deleteTransaction")
    throw e
  }
  if ("error" in result) return result
  const removed = result
  if (removed.count === 0) {
    return { error: "This transaction was changed by someone else since you opened it. Reload the page and try again." }
  }
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidateReports()
}

const REVERSE_BUSY = { error: "Couldn't reverse the transaction because it was being changed at the same time. Try again." }
const ALREADY_REVERSED_ERROR = "This transaction has already been reversed."
const REVERSE_XFER_ERROR = "Transactions on the internal transfer account cannot be reversed here."
const REVERSE_UNSUPPORTED_ERROR = "Only a plain ledger entry can be reversed here. Petty cash and invoice payments are reversed from their own screens."

/**
 * Reverse a ledger entry. ADMIN/PASTOR only. Entries inside the retention window cannot be deleted, so a
 * mis-keyed one is corrected by posting an offsetting negative entry (same type, category, payment account,
 * fund and party) dated today, linked to the original through its audit trail. Both rows are then flagged
 * reconciled and frozen (see `isReversalPairRow`), and the correct entry is re-keyed as a new transaction.
 * No schema change: the link lives in the `TRANSACTION_CREATED` audit metadata, like an invoice-unmark reversal.
 * @param id transaction to reverse
 */
export async function reverseTransaction(id: number): Promise<ActionResult> {
  return guardedAction(
    { guard: canAccessAccounting, feature: "accounting", args: z.tuple([pgIdArg]) },
    [id],
    ({ session }, [id]) => reverseTransactionHandler(actorId(session), id),
  )
}

/**
 * Body of `reverseTransaction`, run after its role, feature and argument checks.
 * @param actor validated numeric id of the signed-in user, for the audit row
 * @param id transaction to reverse
 */
async function reverseTransactionHandler(actor: number, id: number): Promise<ActionResult> {
  const reversalDate = sydneyToday()
  const existing = await prisma.transaction.findUnique({
    where: { id },
    select: { id: true, date: true, reconciled: true, amount: true, pettyCashReceiptId: true, pettyCashExpenseId: true, pettyCashTransferId: true, invoiceId: true },
  })
  if (!existing) return { error: "Not found" }
  if (existing.pettyCashReceiptId != null || existing.pettyCashExpenseId != null || existing.pettyCashTransferId != null || existing.invoiceId != null)
    return { error: REVERSE_UNSUPPORTED_ERROR }
  if (existing.reconciled) return { error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before reversing it." }
  if (Number(existing.amount) <= 0) return { error: "Only entries with a positive amount can be reversed." }
  if (await isReversalPairRow(prisma, id)) return { error: ALREADY_REVERSED_ERROR }
  const lockError = (await assertUnlocked(existing.date)) ?? (await assertUnlocked(reversalDate))
  if (lockError) return { error: lockError }

  let result: { error: string } | { reversalId: number }
  try {
    result = await serializableWrite<{ error: string } | { reversalId: number }>(async (tx) => {
      // Everything is re-read in this tx: a reconcile, lock change, link or second reversal after the pre-checks must still block it.
      const row = await tx.transaction.findUnique({
        where: { id },
        select: {
          amount: true, type: true, accountId: true, paymentAccountId: true, fundId: true, familyId: true, personId: true, isGiving: true,
          date: true, reconciled: true, pettyCashReceiptId: true, pettyCashExpenseId: true, pettyCashTransferId: true, invoiceId: true,
          bankRef: true, account: { select: { code: true } },
        },
      })
      if (!row) return { error: "Not found" }
      // An imported deposit adopted by a petty cash transfer must be handled from the transfer, as with delete.
      if (row.bankRef && row.type === "INCOME" && row.account?.code === "XFER" && (await depositLinkedToTransfer(tx, row.bankRef)))
        return { error: DEPOSIT_LINKED_ERROR }
      // The internal-transfer account is a clearing account (mirrors updateTransaction): the offset would post onto it.
      if (row.account?.code === XFER_CODE) return { error: REVERSE_XFER_ERROR }
      if (row.pettyCashReceiptId != null || row.pettyCashExpenseId != null || row.pettyCashTransferId != null || row.invoiceId != null)
        return { error: REVERSE_UNSUPPORTED_ERROR }
      if (row.reconciled) return { error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before reversing it." }
      if (await isReversalPairRow(tx, id)) return { error: ALREADY_REVERSED_ERROR }
      const txLockError = (await assertUnlockedTx(tx, row.date)) ?? (await assertUnlockedTx(tx, reversalDate))
      if (txLockError) return { error: txLockError }
      // The offset posts to the original's own category; it may have been deactivated since, which is fine for a correction.
      if (!(await accountMatches(tx, row.accountId, row.type, { allowInactive: true }))) return { error: "Invalid category" }
      // Freeze the original (reconciled predicate guards a concurrent flip) so it can't be edited or deleted alone.
      const frozen = await tx.transaction.updateMany({ where: { id, reconciled: false, invoiceId: null }, data: { reconciled: true } })
      if (frozen.count === 0) return { error: REVERSE_BUSY.error }
      const reversal = await tx.transaction.create({
        data: {
          date: reversalDate, type: row.type, amount: `-${row.amount.toString()}`, accountId: row.accountId,
          paymentAccountId: row.paymentAccountId, fundId: row.fundId, familyId: row.familyId, personId: row.personId,
          isGiving: row.isGiving, reconciled: true,
          description: encrypt(`Reversal of transaction #${id}`), notes: encrypt(`Reverses transaction #${id}`),
        },
        select: { id: true },
      })
      await logAuditGuardedTx(tx, actor, "TRANSACTION_CREATED", "Transaction", reversal.id, {
        amount: `-${row.amount.toString()}`, type: row.type, accountId: row.accountId, source: "manual-reversal", reversesTransactionId: id,
      })
      // Both rows end up reconciled (the original flipped above, the reversal created reconciled), as toggleReconciled audits.
      await logAuditGuardedTx(tx, actor, "TRANSACTION_RECONCILED", "Transaction", id, { reconciled: true, paymentAccountId: row.paymentAccountId, reason: "manual-reversal" })
      await logAuditGuardedTx(tx, actor, "TRANSACTION_RECONCILED", "Transaction", reversal.id, { reconciled: true, paymentAccountId: row.paymentAccountId, reason: "manual-reversal" })
      return { reversalId: reversal.id }
    }, REVERSE_BUSY, GONE)
  } catch (e) {
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "reverseTransaction")
    throw e
  }
  if ("error" in result) return result
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidatePath("/accounting/reconciliation")
  revalidateReports()
}
