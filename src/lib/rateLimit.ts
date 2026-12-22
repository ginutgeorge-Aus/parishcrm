import "server-only"
import { dbRateLimit } from "@/lib/dbRateLimit"

/**
 * Rate limiter used by routes, pages and Server Actions. Backed by the
 * Postgres limiter in `dbRateLimit.ts`, so limits survive restarts and are
 * shared across replicas. Fixed window, keyed by an arbitrary string
 * (e.g. `search:<userId>`).
 *
 * Callers that need to refund a slot should use `dbRateLimitCharge` /
 * `dbRateLimitRefund` directly.
 * @param key rate-limit key
 * @param limit max requests per window
 * @param windowMs window length in ms
 * @param now current time in ms (injectable for tests)
 * @returns true when the request is allowed, false once the key hit `limit` in the window
 */
export async function rateLimit(key: string, limit: number, windowMs: number, now: number = Date.now()): Promise<boolean> {
  return dbRateLimit(key, limit, windowMs, now)
}
