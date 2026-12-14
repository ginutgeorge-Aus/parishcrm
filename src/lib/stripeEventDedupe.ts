import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"
import { isP2002 } from "@/lib/validation"

/** Stripe retries a failed delivery for about 3 days; keep ids well past that. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** A claim not completed within this long is presumed dead (process killed mid-handler) and may be taken over. */
const LEASE_MS = 5 * 60 * 1000
/** Share of claims that also purge expired ids (keeps the table small without a cron). */
const PRUNE_SAMPLE = 0.02

/**
 * Atomically claim a Stripe event id before its handler runs. The insert is the lock: of two
 * simultaneous deliveries only one creates the row; the other hits the unique index (P2002) and must
 * skip. Fails open: a non-P2002 DB error is logged and the event is processed anyway, which is safe
 * because every handler is idempotent (this table is defence in depth, never the only guard).
 * @param eventId the signed event's `id`
 * @param random injectable for tests; a value below the prune sample also purges expired ids
 * @returns true when the caller should process the event, false when it is a duplicate
 */
export async function claimStripeEvent(eventId: unknown, random: number = Math.random()): Promise<boolean> {
  if (typeof eventId !== "string" || !eventId) return true
  try {
    await prisma.stripeEvent.create({ data: { id: eventId } })
  } catch (e) {
    if (isP2002(e)) return reclaimStaleClaim(eventId)
    logger.warn("[stripe-webhook] event claim failed; processing the event")
    return true
  }
  if (random < PRUNE_SAMPLE) {
    try {
      await prisma.stripeEvent.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - RETENTION_MS) } } })
    } catch {
      logger.warn("[stripe-webhook] event prune failed")
    }
  }
  return true
}

/**
 * Take over a claim whose handler never finished (lease expired, never completed). The conditional
 * update is atomic, so of several retries only one wins. Fails closed on a DB error: skipping is
 * safe because Stripe retries again.
 * @param eventId the already-claimed event id
 * @returns true when this caller now owns the claim and should process the event
 */
async function reclaimStaleClaim(eventId: string): Promise<boolean> {
  try {
    const now = Date.now()
    const { count } = await prisma.stripeEvent.updateMany({
      where: { id: eventId, completedAt: null, processedAt: { lt: new Date(now - LEASE_MS) } },
      data: { processedAt: new Date(now) },
    })
    return count === 1
  } catch {
    logger.warn("[stripe-webhook] stale claim takeover failed; skipping this delivery")
    return false
  }
}

/**
 * Mark a claim completed after a 2xx result so it is never taken over. Never throws: if it fails the
 * lease just expires and a retry re-runs the (idempotent) handler.
 * @param eventId the signed event's `id`
 */
export async function completeStripeEvent(eventId: unknown): Promise<void> {
  if (typeof eventId !== "string" || !eventId) return
  try {
    await prisma.stripeEvent.updateMany({ where: { id: eventId }, data: { completedAt: new Date() } })
  } catch {
    logger.warn("[stripe-webhook] event completion mark failed; a retry may re-run the handler")
  }
}

/**
 * Drop a claim so Stripe's retry of a failed delivery is processed. Never throws: a failed release
 * must not mask the handler's own error.
 * @param eventId the signed event's `id`
 */
export async function releaseStripeEvent(eventId: unknown): Promise<void> {
  if (typeof eventId !== "string" || !eventId) return
  try {
    await prisma.stripeEvent.deleteMany({ where: { id: eventId } })
  } catch {
    logger.warn("[stripe-webhook] event claim release failed; a retry may be skipped")
  }
}
