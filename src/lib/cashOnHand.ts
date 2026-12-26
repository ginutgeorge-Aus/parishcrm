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
 * @returns the latest session (a title that does not parse falls back to its openedAt), or null for an empty list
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

/** Earliest and latest CASH opening-balance anchor dates (each stored at 00:00 UTC). */
type AnchorSpan = { first: Date; last: Date }

type ChainRow = {
  status?: string
  closingVariance?: Money | null
  closedAt?: Date | null
  title?: string
  openedAt?: Date
}

/**
 * Counted variances (counted cash minus system balance) already baked into a session's opening balance
 * through the auto-open chain. A closed session opens its successor from the physical count, and that
 * variance is never posted to the ledger, so it must not read as ledger drift. Follows the
 * `carriedFromSessionId` provenance written when a session is auto-opened (the same link the close-time
 * roll-forward uses). Manually opened sessions have no provenance and break the chain: their opening is a
 * manual figure, not an inherited count.
 * Two bulk reads (all provenance rows, then the chain's sessions) keep this cheap inside the page's
 * interactive transaction; the walk itself is in memory.
 * A variance counts only if it actually reached the walked session's opening: the close-time roll-forward
 * updates just the immediate OPEN successor, and a later session copies its predecessor's opening only if
 * created after that update, so each link of the chain is checked.
 * A variance is skipped when the prior closed before the first CASH anchor day (the ledger baseline already
 * reflects the count) and the comparison is unavailable (null) when the prior closed from the first anchor day
 * through the last anchor day: a date-only anchor cannot be ordered against a same-day close, and
 * differently anchored accounts do not share one baseline.
 * @param db client or transaction client
 * @param sessionId the session whose opening balance to trace back from
 * @param anchors earliest and latest CASH opening-balance anchor dates, or null when there are none
 * @returns summed inherited variance in cents (negative for a shortfall), or null when the total cannot be
 *   established (chain longer than the walk limit, or an ambiguous anchor ordering)
 */
async function inheritedVarianceCents(db: Db, sessionId: number, anchors: AnchorSpan | null): Promise<number | null> {
  const logs = await db.auditLog.findMany({
    where: { action: "PETTY_CASH_SESSION_AUTO_OPENED", resourceType: "PettyCashSession" },
    orderBy: { id: "asc" },
    select: { resourceId: true, metadata: true },
  })
  // Later rows overwrite earlier ones, so the newest provenance wins per session.
  const carriedFrom = new Map<number, number>()
  for (const l of logs) {
    const from = (l.metadata as { carriedFromSessionId?: unknown } | null | undefined)?.carriedFromSessionId
    if (typeof l.resourceId === "number" && typeof from === "number") carriedFrom.set(l.resourceId, from)
  }
  const ids = [sessionId]
  const seen = new Set<number>(ids)
  for (let hops = 0; hops < MAX_CARRY_HOPS; hops++) {
    const from = carriedFrom.get(ids[ids.length - 1])
    if (from === undefined || seen.has(from)) break
    ids.push(from)
    seen.add(from)
  }
  // Walk limit reached: only a link still to follow makes the total partial.
  const more = carriedFrom.get(ids[ids.length - 1])
  if (ids.length > MAX_CARRY_HOPS && more !== undefined && !seen.has(more)) return null
  if (ids.length === 1) return 0
  const rows = await db.pettyCashSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, status: true, closingVariance: true, closedAt: true, title: true, openedAt: true },
  })
  const byId = new Map<number, ChainRow>(rows.map((r) => [r.id, r]))
  const chain = ids.map((id) => byId.get(id))
  const closedAtOf = (r: ChainRow | undefined) => (r?.status === "CLOSED" ? (r.closedAt ?? null) : null)
  const anchorEnd = anchors === null ? null : endOfDayUTC(anchors.last)
  let total = 0
  for (let i = 1; i < chain.length; i++) {
    const prior = chain[i]
    if (prior?.status !== "CLOSED" || prior.closingVariance === null || prior.closingVariance === undefined) continue
    const closed = prior.closedAt ?? (prior.title ? sessionDateFromTitle(prior.title) : null) ?? prior.openedAt ?? null
    if (anchors !== null && anchorEnd !== null) {
      if (closed === null) return null
      if (closed < anchors.first) continue
      if (closed <= anchorEnd) return null
    }
    let reached = true
    for (let j = i - 1; j >= 0 && reached; j--) {
      const next = chain[j]
      const yClosed = closedAtOf(next)
      if (j === i - 1) {
        reached = yClosed === null || (closed !== null && yClosed >= closed)
      } else {
        const mid = chain[j + 1]
        const midClosed = closedAtOf(mid)
        const copied = closed !== null && next?.openedAt !== undefined && next.openedAt >= closed
        const rolled =
          midClosed !== null && (closed === null || midClosed >= closed) && (yClosed === null || yClosed >= midClosed)
        reached = copied || rolled
      }
    }
    if (reached) total += toCents(prior.closingVariance)
  }
  return total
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
  const span = anchors.reduce<AnchorSpan | null>(
    (m, a) =>
      m === null
        ? { first: a.asOfDate, last: a.asOfDate }
        : { first: a.asOfDate < m.first ? a.asOfDate : m.first, last: a.asOfDate > m.last ? a.asOfDate : m.last },
    null,
  )
  const inherited = await inheritedVarianceCents(db, latest.id, span)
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
