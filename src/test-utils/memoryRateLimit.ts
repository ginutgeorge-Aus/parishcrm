/**
 * In-memory stand-in for the database-backed `@/lib/rateLimit`, for suites that
 * exercise a real throttle without a database. Wire it with
 * `jest.mock("@/lib/rateLimit", () => require("@/test-utils/memoryRateLimit"))`
 * and call `__resetRateLimit()` between cases.
 */
const buckets = new Map<string, { count: number; reset: number }>()

/**
 * Fixed-window limiter with the same async signature as the real one.
 * @param key rate-limit key
 * @param limit max requests per window
 * @param windowMs window length in ms
 * @param now current time in ms
 * @returns true when the request is allowed
 */
export async function rateLimit(key: string, limit: number, windowMs: number, now: number = Date.now()): Promise<boolean> {
  const entry = buckets.get(key)
  if (!entry || now >= entry.reset) {
    buckets.set(key, { count: 1, reset: now + windowMs })
    return true
  }
  if (entry.count >= limit) return false
  entry.count++
  return true
}

/**
 * In-memory stand-in for `auditGate`: true once per key per window.
 * @param key audit-gate key
 * @param windowMs window length in ms
 * @param now current time in ms
 * @returns true when this denial should be audited
 */
export async function auditGate(key: string, windowMs: number, now: number = Date.now()): Promise<boolean> {
  return rateLimit(key, 1, windowMs, now)
}

/** Clears every bucket so cases start from a clean slate. */
export function __resetRateLimit(): void {
  buckets.clear()
}
