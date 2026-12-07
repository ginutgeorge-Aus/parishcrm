"use server"

import { actorId } from "@/lib/actor"
import { revalidatePath } from "next/cache"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting } from "@/lib/roleGuard"
import { AuditWriteError, auditWriteFailedResult, logAuditGuardedTx } from "@/lib/auditGuard"
import { isP2034, isValidPgId } from "@/lib/validation"
import { assertUnlocked, assertUnlockedTx } from "@/lib/accountingLock"
import { isReversalPairRow } from "@/lib/reversalPair"
import type { ActionResult, ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { requireRoleOnly } from "@/lib/requireRole"

/**
 * Maps a failed reconcile write transaction to an action result: a rolled-back audit
 * write gets the audit-specific message (logged server-side); a P2034 conflict on this
 * plain (non-retrying) tx is a "try again". Anything else returns null (caller rethrows).
 * @param e the caught error
 * @param label action name for the server log
 */
function mapReconcileWriteError(e: unknown, label: string): { error: string } | null {
  if (e instanceof AuditWriteError) return auditWriteFailedResult(e, label)
  if (isP2034(e)) return { error: "Conflict while saving — please try again." }
  return null
}

/** Shown when the row's reconciled flag changed between the read and the toggle write. */
const TOGGLE_CHANGED_ERROR = "This transaction was changed by someone else since you opened it. Reload the page and try again."

/** Flip a transaction's reconciled flag. ADMIN/PASTOR only. */
export async function toggleReconciled(
  id: number,
  expectedPaymentAccountId: number
): Promise<ActionResult> {
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("reconciliation")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid ID" }
  if (!isValidPgId(expectedPaymentAccountId)) return { error: "Invalid account" }

  const existing = await prisma.transaction.findUnique({
    where: { id },
    select: { id: true, date: true, reconciled: true, paymentAccountId: true },
  })
  if (!existing) return { error: "Not found" }
  // Ownership guard: the toggle is rendered per-account on the
  // reconciliation page. Reject a crafted id pointing at a different account so
  // it can't silently flip — and corrupt the equation of — an account the
  // caller isn't viewing. Same opaque "Not found" as a missing row.
  if (existing.paymentAccountId !== expectedPaymentAccountId) return { error: "Not found" }

  const lockError = await assertUnlocked(existing.date)
  if (lockError) return { error: lockError }

  const next = !existing.reconciled
  // An invoice-unmark reversal pair stays reconciled: un-reconciling one half would allow editing/deleting it alone.
  if (!next && (await isReversalPairRow(prisma, id)))
    return { error: "This transaction is part of an invoice reversal and must stay reconciled." }
  try {
    const txError = await prisma.$transaction(async (tx): Promise<{ error: string } | null> => {
      // Period-lock re-check inside the write (AUD-3-08): a lock set after the pre-check must still block the flip.
      const lockErrorTx = await assertUnlockedTx(tx, existing.date)
      if (lockErrorTx) return { error: lockErrorTx }
      // Guarded on the flag as read above: a concurrent toggle matches 0 rows instead of being silently flipped back.
      const res = await tx.transaction.updateMany({
        where: { id, reconciled: existing.reconciled },
        data: { reconciled: next },
      })
      if (res.count === 0) return { error: TOGGLE_CHANGED_ERROR }
      await logAuditGuardedTx(tx, actorId(session), "TRANSACTION_RECONCILED", "Transaction", id, {
        reconciled: next,
        paymentAccountId: existing.paymentAccountId,
      })
      return null
    })
    if (txError) return txError
  } catch (e) {
    const failed = mapReconcileWriteError(e, "toggleReconciled")
    if (failed) return failed
    throw e
  }
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidatePath("/accounting/reconciliation")
}

// Bound the selection to the reconciliation page's own row cap so a
// crafted payload can't ask to flip an unbounded set in one call.
const RECONCILE_MANY_MAX_IDS = 1000

const ReconcileManySchema = z.object({
  ids: z.array(z.number().int().positive().max(2147483647)).min(1).max(RECONCILE_MANY_MAX_IDS),
})

/**
 * Mark a user-selected set of transactions reconciled in one action.
 * Unlike the removed "reconcile all" button, the caller picks specific
 * rows — this is the multi-row form of the per-row toggle, not a period finalize.
 */
export async function reconcileMany(
  ids: number[],
  expectedPaymentAccountId: number
): Promise<ActionResultWithSuccess> {
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("reconciliation")
  if (off) return off

  if (!isValidPgId(expectedPaymentAccountId)) return { error: "Invalid account" }
  const parsed = ReconcileManySchema.safeParse({ ids })
  if (!parsed.success) return { error: "Invalid selection" }
  const uniqueIds = Array.from(new Set(parsed.data.ids))

  const rows = await prisma.transaction.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, date: true, paymentAccountId: true, reconciled: true },
  })
  // Every selected row must exist and belong to the viewed account — a crafted
  // id pointing at another account (or a missing row) rejects the whole batch,
  // same opaque "Not found" as the single toggle.
  if (
    rows.length !== uniqueIds.length ||
    rows.some((r) => r.paymentAccountId !== expectedPaymentAccountId)
  ) {
    return { error: "Not found" }
  }

  // Locks cover dates on or before the lock date, so the earliest selected date
  // is locked iff any selected date is — guarding it rejects the whole batch.
  const minDate = rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0].date)
  const lockError = await assertUnlocked(minDate)
  if (lockError) return { error: lockError }

  const toReconcile = rows.filter((r) => !r.reconciled).map((r) => r.id)
  // Nothing to flip: no write and no audit row (a no-op must not log an event).
  let reconciledCount = 0
  if (toReconcile.length > 0) {
    try {
      const outcome = await prisma.$transaction(async (tx): Promise<{ error: string } | { count: number }> => {
        // Period-lock re-check inside the write (AUD-3-08), on the earliest selected date as above.
        const lockErrorTx = await assertUnlockedTx(tx, minDate)
        if (lockErrorTx) return { error: lockErrorTx }
        // `reconciled: false` guard + the returned count keep the audit row accurate
        // if a concurrent toggle flipped some of these rows after the read above.
        const res = await tx.transaction.updateMany({
          where: { id: { in: toReconcile }, reconciled: false },
          data: { reconciled: true },
        })
        // Skip the audit when a concurrent toggle already flipped every row.
        if (res.count > 0)
          await logAuditGuardedTx(tx, actorId(session), "TRANSACTION_RECONCILED", "Transaction", undefined, {
            reconciled: true,
            paymentAccountId: expectedPaymentAccountId,
            count: res.count,
          })
        return { count: res.count }
      })
      if ("error" in outcome) return outcome
      reconciledCount = outcome.count
    } catch (e) {
      const failed = mapReconcileWriteError(e, "reconcileMany")
      if (failed) return failed
      throw e
    }
  }
  // No revalidateReports() here: the pl/balance-sheet/budget-vs-actual/
  // funds reports aggregate ALL transactions since asOfDate regardless of the
  // `reconciled` flag (book balance) — flipping reconciled never changes
  // their figures. Matches toggleReconciled and saveStatementBalance's
  // non-reconciling path, neither of which call it either.
  revalidatePath("/accounting")
  revalidatePath("/accounting/transactions")
  revalidatePath("/accounting/reconciliation")
  return {
    success: `${reconciledCount} transaction${reconciledCount === 1 ? "" : "s"} reconciled.`,
  }
}
