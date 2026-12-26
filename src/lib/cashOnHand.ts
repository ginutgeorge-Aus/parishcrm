import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { calcRunningBalance } from "@/lib/pettyCashLedger"
import { type Money, toCents, sessionDateFromTitle } from "@/lib/formatting"
import { endOfDayUTC } from "@/lib/dates"

/** A Prisma client or interactive-transaction client, so both readers can share one snapshot. */
type Db = Prisma.TransactionClient

/** Result of comparing the session cash figure with the CASH ledger balance. */
export type CashComparison = {
  sessionsCents: number
  ledgerCents: number | null
  /** sessions − ledger; null when there is no ledger figure to compare against. */
  differenceCents: number | null
  status: "match" | "drift" | "no-ledger"
}

/**
 * Pick the session dated latest (from its title, not openedAt — backfilled sessions share one
 * openedAt). The latest session's figure already carries every earlier session forward, so it is
 * the single cash-on-hand figure; summing sessions would double-count the carried float.
 * @param sessions candidate sessions
 * @returns the latest session, or null when none has a parseable title
 */
export function pickLatestSession<T extends { id: number; title: string; openedAt: Date }>(sessions: T[]): T | null {
  let best: T | null = null
  let bestT = -Infinity
  for (const c of sessions) {
    const d = sessionDateFromTitle(c.title)
    const t = (d ?? c.openedAt).getTime()
    // Ties: later openedAt, then higher id, so the choice is stable across requests.
    if (
      t > bestT ||
      (t === bestT &&
        best !== null &&
        (c.openedAt > best.openedAt || (c.openedAt.getTime() === best.openedAt.getTime() && c.id > best.id)))
    ) {
      best = c
      bestT = t
    }
  }
  return best
}

/**
 * Cash in a session in cents: the system running balance (opening + receipts − expenses −
 * transfers). The physical count is deliberately not used: the ledger is built from the same
 * entries, so a counted variance must not read as ledger drift.
 * @param s session with its entry amounts
 */
export function sessionCashCents(s: {
  openingBalance: Money
  receipts: { amount: Money }[]
  expenses: { amount: Money }[]
  transfers: { amount: Money }[]
}): number {
  return toCents(calcRunningBalance(s.openingBalance, s.receipts, s.expenses, s.transfers))
}

/**
 * Compare the sessions figure with the CASH ledger balance, in integer cents.
 * @param sessionsCents the single session cash-on-hand figure
 * @param ledgerCents the CASH ledger balance, or null when none can be computed
 */
export function compareCashOnHand(sessionsCents: number, ledgerCents: number | null): CashComparison {
  if (ledgerCents === null) return { sessionsCents, ledgerCents, differenceCents: null, status: "no-ledger" }
  const differenceCents = sessionsCents - ledgerCents
  return { sessionsCents, ledgerCents, differenceCents, status: differenceCents === 0 ? "match" : "drift" }
}

/** Longest auto-open chain walked when summing inherited counted variances (a weekly chain, so ~4 years). */
const MAX_CARRY_HOPS = 200

/**
 * Counted variances (counted cash minus system balance) already baked into a session's opening balance
 * through the auto-open chain. A closed session opens its successor from the physical count, and that
 * variance is never posted to the ledger, so it must not read as ledger drift. Follows the
 * `carriedFromSessionId` provenance written when a session is auto-opened (the same link the close-time
 * roll-forward uses), so both successor creation and roll-forward are covered. Manually opened sessions
 * have no provenance and break the chain: their opening is a manual figure, not an inherited count.
 * A variance from a session closed on or before the `baselineFrom` day is skipped: the CASH opening balance is
 * anchored at or after it, so the ledger baseline already reflects the counted figure (an as-of date is stored
 * at 00:00 UTC, so a same-day close is treated as reflected).
 * A variance is also skipped when its successor had already closed before the prior session closed: the
 * close-time roll-forward only reaches a still-OPEN successor, so that count never entered the successor's
 * opening balance.
 * @param db client or transaction client
 * @param sessionId the session whose opening balance to trace back from
 * @param baselineFrom latest CASH opening-balance anchor date, or null when there is none
 * @returns summed inherited variance in cents (negative for a shortfall), or null when the chain is longer
 *   than the walk limit so the total would be partial
 */
async function inheritedVarianceCents(db: Db, sessionId: number, baselineFrom: Date | null): Promise<number | null> {
  let total = 0
  let id = sessionId
  const seen = new Set<number>([id])
  const baselineEnd = baselineFrom === null ? null : endOfDayUTC(baselineFrom)
  const start = await db.pettyCashSession.findUnique({ where: { id }, select: { status: true, closedAt: true } })
  // When the session we walk from closed (null while open or unknown): a prior's count only reached it if it was still open.
  let successorClosedAt: Date | null = start?.status === "CLOSED" ? (start.closedAt ?? null) : null
  for (let hops = 0; hops < MAX_CARRY_HOPS; hops++) {
    const log = await db.auditLog.findFirst({
      where: { action: "PETTY_CASH_SESSION_AUTO_OPENED", resourceType: "PettyCashSession", resourceId: id },
      orderBy: { id: "desc" },
      select: { metadata: true },
    })
    const from = (log?.metadata as { carriedFromSessionId?: unknown } | null | undefined)?.carriedFromSessionId
    if (typeof from !== "number" || seen.has(from)) return total
    const prior = await db.pettyCashSession.findUnique({
      where: { id: from },
      select: { status: true, closingVariance: true, closedAt: true, title: true, openedAt: true },
    })
    if (prior?.status === "CLOSED" && prior.closingVariance !== null && prior.closingVariance !== undefined) {
      // Only date the close when a baseline or a closed successor makes it matter.
      const priorClosed = baselineEnd === null && successorClosedAt === null ? null : (prior.closedAt ?? sessionDateFromTitle(prior.title) ?? prior.openedAt)
      const afterBaseline = baselineEnd === null || (priorClosed !== null && priorClosed > baselineEnd)
      const reachedSuccessor = successorClosedAt === null || (priorClosed !== null && successorClosedAt >= priorClosed)
      if (afterBaseline && reachedSuccessor) total += toCents(prior.closingVariance)
    }
    successorClosedAt = prior?.status === "CLOSED" ? (prior.closedAt ?? null) : null
    seen.add(from)
    id = from
  }
  // Walk limit reached: only a link still to follow makes the total partial.
  const next = await db.auditLog.findFirst({
    where: { action: "PETTY_CASH_SESSION_AUTO_OPENED", resourceType: "PettyCashSession", resourceId: id },
    orderBy: { id: "desc" },
    select: { metadata: true },
  })
  const more = (next?.metadata as { carriedFromSessionId?: unknown } | null | undefined)?.carriedFromSessionId
  return typeof more === "number" && !seen.has(more) ? null : total
}

/** The cash-on-hand figure shown, plus the basis used to compare it with the ledger. */
export type SessionsCash = {
  /** The latest session's running balance, exactly as shown on its page. */
  runningCents: number
  /** Running balance minus inherited counted variances (comparable with the ledger); null when it cannot be traced. */
  comparableCents: number | null
}

/**
 * The single cash-on-hand figure across all petty cash sessions (unaffected by list filters): the latest
 * session's running balance (see {@link pickLatestSession}), plus a comparison basis that removes counted
 * variances inherited through its opening balance (see {@link inheritedVarianceCents}) so it stays
 * comparable with the ledger. The displayed figure is never adjusted.
 * @param db optional transaction client, so this and the ledger read share one snapshot
 * @returns the figures, or null when there are no sessions
 */
export async function getSessionsCash(db: Db = prisma): Promise<SessionsCash | null> {
  const all = await db.pettyCashSession.findMany({ select: { id: true, title: true, openedAt: true } })
  const latest = pickLatestSession(all)
  if (!latest) return null
  const full = await db.pettyCashSession.findUnique({
    where: { id: latest.id },
    select: {
      openingBalance: true,
      receipts: { select: { amount: true } },
      expenses: { select: { amount: true } },
      transfers: { select: { amount: true } },
    },
  })
  if (!full) return null
  const runningCents = sessionCashCents(full)
  const anchors = await db.accountOpeningBalance.findMany({
    where: { paymentAccount: { kind: "CASH" } },
    select: { asOfDate: true },
  })
  const baselineFrom = anchors.reduce<Date | null>((m, a) => (m === null || a.asOfDate > m ? a.asOfDate : m), null)
  const inherited = await inheritedVarianceCents(db, latest.id, baselineFrom)
  return { runningCents, comparableCents: inherited === null ? null : runningCents - inherited }
}

/**
 * CASH ledger balance in cents as at a date: each CASH payment account's opening balance plus
 * income minus expense from its anchor date (same rule as the balance sheet).
 * @param asAt the as-at day (end of that day is included)
 * @param db optional transaction client, so this and the sessions read share one snapshot
 * @returns total cents, or null when any CASH account has no opening balance or is anchored after `asAt`
 */
export async function getCashLedgerCents(asAt: Date, db: Db = prisma): Promise<number | null> {
  const accounts = await db.paymentAccount.findMany({ where: { kind: "CASH" }, select: { id: true } })
  if (accounts.length === 0) return null
  const openings = await db.accountOpeningBalance.findMany({
    where: { paymentAccountId: { in: accounts.map((a) => a.id) } },
  })
  const end = endOfDayUTC(asAt)
  // A partial total would read as false drift, so every CASH account needs a usable anchor.
  if (openings.length < accounts.length || openings.some((ob) => end < ob.asOfDate)) return null
  let total = 0
  for (const ob of openings) {
    const range = { gte: ob.asOfDate, lte: end }
    const [income, expense] = await Promise.all([
      db.transaction.aggregate({ where: { paymentAccountId: ob.paymentAccountId, type: "INCOME", date: range }, _sum: { amount: true } }),
      db.transaction.aggregate({ where: { paymentAccountId: ob.paymentAccountId, type: "EXPENSE", date: range }, _sum: { amount: true } }),
    ])
    total += toCents(ob.amount) + toCents(income._sum.amount ?? 0) - toCents(expense._sum.amount ?? 0)
  }
  return openings.length > 0 ? total : null
}
