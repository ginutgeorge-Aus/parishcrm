// Plain module (no "use server"): shared negative-float helpers for the petty-cash
// entry actions. Reads the ledger on the CALLER's transaction client so the balance
// check sees the same snapshot as the write that follows it.
import { toCents } from "@/lib/formatting"
import { calcRunningBalance } from "@/lib/pettyCashLedger"
import type { Prisma } from "@/lib/generated/prisma/client"

/** Thrown inside a plain (non-retrying) write tx to abort it with a soft negative-float warning. */
export class NegativeFloatError extends Error {}

/** Session running balance plus per-entry amounts, all read in one query on one client. */
export type FloatSnapshot = {
  /** opening + receipts - expenses - transfers, in cents */
  balanceCents: number
  /** Amount in cents of a receipt in this session, or null if it is gone. */
  receiptCents: (id: number) => number | null
  /** Amount in cents of an expense in this session, or null if it is gone. */
  expenseCents: (id: number) => number | null
}

/**
 * Reads a session's running balance and entry amounts on `tx` (call it inside the write
 * transaction so the figure can't be stale relative to the write).
 * @param tx the transaction client of the write that follows
 * @param sessionId petty-cash session to read
 * @returns the snapshot, or null when the session no longer exists
 */
export async function readFloatSnapshotTx(
  tx: Prisma.TransactionClient,
  sessionId: number,
): Promise<FloatSnapshot | null> {
  const s = await tx.pettyCashSession.findUnique({
    where: { id: sessionId },
    select: {
      openingBalance: true,
      receipts: { select: { id: true, amount: true } },
      expenses: { select: { id: true, amount: true } },
      transfers: { select: { amount: true } },
    },
  })
  if (!s) return null
  return {
    balanceCents: toCents(calcRunningBalance(s.openingBalance, s.receipts, s.expenses, s.transfers)),
    receiptCents: (id) => {
      const r = s.receipts.find((x) => x.id === id)
      return r ? toCents(r.amount) : null
    },
    expenseCents: (id) => {
      const x = s.expenses.find((e) => e.id === id)
      return x ? toCents(x.amount) : null
    },
  }
}
