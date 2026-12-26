import "server-only"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { logger } from "@/lib/logger"

/** Error class name only: raw store error text can carry connection strings or query details. */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e
}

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
    logger.error("[rateLimit] limiter store failed; denying request", { errorName: errorName(e) })
    return false
  }
}

/** Upper bound on keys held by the in-process audit window, so a flood cannot grow it without limit. */
const AUDIT_FALLBACK_MAX_KEYS = 500
const auditFallback = new Map<string, number>()

function rememberAudit(key: string, until: number): void {
  if (auditFallback.size < AUDIT_FALLBACK_MAX_KEYS) auditFallback.set(key, until)
}

/**
 * Once-per-window gate for writing a denial audit row (a flood of denied requests writes one row, not
 * thousands). Unlike `rateLimit` it does NOT treat a limiter-store failure as "already audited": on a store
 * error it falls back to a bounded in-process window (max 500 keys per process), so denials stay auditable
 * during an outage. The local window is shared by both paths: an admission from either store (DB or fallback)
 * is remembered locally, so a store transition inside the window cannot admit the same key twice.
 * @param key audit-gate key
 * @param windowMs window length in ms
 * @param now current time in ms (injectable for tests)
 * @returns true when this denial should be audited
 */
export async function auditGate(key: string, windowMs: number, now: number = Date.now()): Promise<boolean> {
  for (const [k, resetAt] of Array.from(auditFallback.entries())) if (now >= resetAt) auditFallback.delete(k)
  if (auditFallback.has(key)) return false
  try {
    const admitted = await dbRateLimit(key, 1, windowMs, now)
    if (!admitted) return false
    // A concurrent call may have been admitted locally while this DB call was in flight.
    if (auditFallback.has(key)) return false
    rememberAudit(key, now + windowMs)
    return true
  } catch (e) {
    logger.error("[rateLimit] audit gate store failed; using bounded in-process fallback", { key, errorName: errorName(e) })
    if (auditFallback.has(key) || auditFallback.size >= AUDIT_FALLBACK_MAX_KEYS) return false
    rememberAudit(key, now + windowMs)
    return true
  }
}

/** Test helper: clear the in-process audit fallback. */
export function __resetAuditFallback(): void {
  auditFallback.clear()
}
