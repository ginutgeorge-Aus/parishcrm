import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"

/** Stripe retries a failed delivery for about 3 days; keep ids well past that. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Share of marks that also purge expired ids (keeps the table small without a cron). */
const PRUNE_SAMPLE = 0.02

/**
 * True when this Stripe event id already finished processing. Fails open: on a DB error the event is
 * processed again, which is safe because every handler is idempotent. This table is defence in depth.
 * @param eventId the signed event's `id`
 */
export async function hasProcessedStripeEvent(eventId: unknown): Promise<boolean> {
  if (typeof eventId !== "string" || !eventId) return false
  try {
    return (await prisma.stripeEvent.findUnique({ where: { id: eventId }, select: { id: true } })) != null
  } catch {
    logger.warn("[stripe-webhook] event dedupe lookup failed; processing the event")
    return false
  }
}

/**
 * Record an event id after its handler returned a 2xx result. Never throws: a duplicate row (two
 * simultaneous deliveries) or a DB error must not turn a handled event into a Stripe retry.
 * @param eventId the signed event's `id`
 * @param random injectable for tests; a value below the prune sample also purges expired ids
 */
export async function markStripeEventProcessed(eventId: unknown, random: number = Math.random()): Promise<void> {
  if (typeof eventId !== "string" || !eventId) return
  try {
    await prisma.stripeEvent.create({ data: { id: eventId } })
    if (random < PRUNE_SAMPLE) {
      await prisma.stripeEvent.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - RETENTION_MS) } } })
    }
  } catch {
    // Duplicate id or transient DB error: the handler already ran.
  }
}
