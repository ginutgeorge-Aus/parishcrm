import "server-only"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { logger } from "@/lib/logger"

/**
 * Rate limiter used by routes, pages and Server Actions. Backed by the
 * Postgres limiter in `dbRateLimit.ts`, so limits survive restarts and are
 * shared across replicas. Fixed window, keyed by an arbitrary string
 * (e.g. `search:<userId>`).
 *
 * Fails closed: if the limiter store errors (connection, pool), the request is
 * denied and the error logged, so callers keep their normal "too many requests"
 * path instead of surfacing a 500.
 *
 * Callers that need to refund a slot should use `dbRateLimitCharge` /
 * `dbRateLimitRefund` directly.
 * @param key rate-limit key
 * @param limit max requests per window
 * @param windowMs window length in ms
 * @param now current time in ms (injectable for tests)
 * @returns true when the request is allowed, false once the key hit `limit` in the window or the store failed
 */
export async function rateLimit(key: string, limit: number, windowMs: number, now: number = Date.now()): Promise<boolean> {
  try {
    return await dbRateLimit(key, limit, windowMs, now)
  } catch (e) {
    logger.error("[rateLimit] limiter store failed; denying request", { error: e instanceof Error ? e.message : String(e) })
    return false
  }
}
