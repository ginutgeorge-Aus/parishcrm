import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"
import { isP2002 } from "@/lib/validation"

/** Stripe retries a failed delivery for about 3 days; keep ids well past that. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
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
    if (isP2002(e)) return false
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
