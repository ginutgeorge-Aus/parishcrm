import "server-only"
import { prisma } from "@/lib/prisma"
import { isP2002 } from "@/lib/validation"

// Postgres-backed fixed-window rate limiter, keyed by an arbitrary string.
// Correct across replicas and restarts, so it is safe even
// if --max-replicas is raised above 1. The only rate limiter in the app. Returns true if the request is
// allowed, false if the key has already hit `limit` within the current window.
//
// Best-effort: no row lock. Two simultaneous requests opening a fresh window
// serialise on the unique key; the loser retries the conditional increment, so
// it is counted rather than wrongly denied. Do not use for high-contention
// counters that need exactness.
//
// Fixed window, no boundary carry-over (accepted): `limit` requests at
// the tail of one window plus `limit` at the head of the next allows ~2x burst.
// Accepted — the login/reset consumers carry per-account lockout backstops; a
// sliding-window rewrite isn't warranted at this scale.

/** Outcome of {@link dbRateLimitCharge}: whether the request was admitted and which window it was counted in. */
export type RateLimitCharge = {
  allowed: boolean
  /** End of the window this request was counted in; null when denied or the window could not be identified. Pass to {@link dbRateLimitRefund}. */
  windowResetAt: Date | null
}

/**
 * Gives back one slot taken by a successful {@link dbRateLimitCharge} on the same key,
 * for callers that charge several budgets in sequence and must not burn the
 * earlier ones when a later one denies. Fenced on the window identity: it only
 * decrements the window the charge was counted in, so a late refund after that
 * window expired never touches a replacement window. No-op when that window is
 * gone, replaced, or the count is already 0.
 * @param key rate-limit key previously charged
 * @param windowResetAt `windowResetAt` returned by the charge being refunded; null is a no-op
 */
export async function dbRateLimitRefund(key: string, windowResetAt: Date | null): Promise<void> {
  if (!windowResetAt) return
  await prisma.rateLimit.updateMany({
    where: { key, resetAt: windowResetAt, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  })
}

/**
 * Same as {@link dbRateLimit} but also reports the window the request was counted in,
 * so a caller that may need to undo the charge can refund exactly that window.
 * @param key rate-limit key
 * @param limit max requests per window
 * @param windowMs window length in ms
 * @param now current time in ms (injectable for tests)
 * @returns `allowed` plus `windowResetAt` (the counted window's end, null when denied)
 */
export async function dbRateLimitCharge(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): Promise<RateLimitCharge> {
  const nowDate = new Date(now)

  /**
   * Conditional increment that returns the counted window's end in the same
   * statement (UPDATE ... RETURNING), so the window identity can never differ
   * from the row that was actually incremented. null when nothing matched.
   */
  const tryCount = async (): Promise<Date | null> => {
    const rows = await prisma.rateLimit.updateManyAndReturn({
      where: { key, resetAt: { gt: nowDate }, count: { lt: limit } },
      data: { count: { increment: 1 } },
      select: { resetAt: true },
    })
    return rows[0]?.resetAt ?? null
  }

  // Always clear THIS key's own expired row (single-row, hits the unique-key
  // index) so the create below starts a fresh window without colliding.
  // `lte`, not `lt`: a window is active only while `resetAt > now` (the
  // updateMany + create both use `> now`). A row whose `resetAt` equals `now`
  // is already expired — with `lt` it survives the prune yet fails the active
  // check, so the key wedges (updateMany misses, create collides → deny).
  await prisma.rateLimit.deleteMany({ where: { key, resetAt: { lte: nowDate } } })

  // Opportunistically prune all other expired rows to bound table growth, but
  // only on a small fraction of calls — otherwise a password-reset flood would
  // fire a full-table DELETE on every request, a DB-side DoS amplifier.
  if (Math.random() < 0.02) {
    await prisma.rateLimit.deleteMany({ where: { resetAt: { lte: nowDate } } })
  }

  // Active window still under the limit → count this request.
  const counted = await tryCount()
  if (counted) return { allowed: true, windowResetAt: counted }

  // No matching active-under-limit row. Either the key has no row (expired and
  // pruned, or never seen) → create a fresh window, or an active row is already
  // at the limit → the unique key collides on create → deny.
  try {
    const resetAt = new Date(now + windowMs)
    await prisma.rateLimit.create({ data: { key, count: 1, resetAt } })
    return { allowed: true, windowResetAt: resetAt }
  } catch (e) {
    // Only a unique-key collision means "active row at the limit". Any other
    // failure (connection, schema) is a real error: surface it rather than
    // mask it as a rate-limit denial.
    if (!isP2002(e)) throw e
    // A simultaneous request may just have opened this window: count against it
    // instead of reporting a fresh window as full. Still denies at the limit.
    const retried = await tryCount()
    if (!retried) return { allowed: false, windowResetAt: null }
    return { allowed: true, windowResetAt: retried }
  }
}

/**
 * Postgres-backed fixed-window limiter; boolean wrapper over {@link dbRateLimitCharge}
 * for callers that never refund.
 * @param key rate-limit key
 * @param limit max requests per window
 * @param windowMs window length in ms
 * @param now current time in ms (injectable for tests)
 * @returns true when the request is allowed
 */
export async function dbRateLimit(key: string, limit: number, windowMs: number, now: number = Date.now()): Promise<boolean> {
  return (await dbRateLimitCharge(key, limit, windowMs, now)).allowed
}
