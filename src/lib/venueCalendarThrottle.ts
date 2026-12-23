// Per-IP throttle for the public venue calendar (/venue/<token>), applied in src/middleware.ts so an
// over-limit request gets a real HTTP 429 (a page component cannot set a status code).
// Deliberately NOT built on `rateLimit` (it imports "server-only", which the middleware bundle must not).
// In-memory fixed window, so per replica (the app-wide `rateLimit` is database-backed); envCheck warns when replicas > 1.

/** Requests allowed per IP per window. */
export const VENUE_CALENDAR_LIMIT = 60
/** Window length in ms. */
export const VENUE_CALENDAR_WINDOW_MS = 60_000

const buckets = new Map<string, { count: number; reset: number }>()

/**
 * Count one calendar request for a client bucket.
 * @param bucket rate-limit key from `rateKeyFromHeaders`
 * @param now injectable clock (ms)
 * @returns allowed, or the seconds to wait (`retryAfter`) when over the limit
 */
export function venueCalendarThrottle(bucket: string, now: number = Date.now()): { ok: true } | { ok: false; retryAfter: number } {
  if (Math.random() < 0.02) {
    for (const [k, v] of Array.from(buckets.entries())) if (now > v.reset) buckets.delete(k)
  }
  const entry = buckets.get(bucket)
  if (!entry || now > entry.reset) {
    buckets.set(bucket, { count: 1, reset: now + VENUE_CALENDAR_WINDOW_MS })
    return { ok: true }
  }
  if (entry.count >= VENUE_CALENDAR_LIMIT) return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.reset - now) / 1000)) }
  entry.count++
  return { ok: true }
}
