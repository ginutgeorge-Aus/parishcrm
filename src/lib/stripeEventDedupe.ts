import { randomInt, randomUUID } from "node:crypto"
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
 * Outcome of claiming a Stripe event id.
 * - `claimed`: the caller owns the claim and must process the event. `token` is a unique nonce stored in the
 *   row's `claimToken` (null only for a missing event id; after an insert error it is kept, as the row may exist):
 *   completion and release are keyed on it, so a superseded handler can never complete or release a newer
 *   owner's claim, even when two deliveries claim in the same millisecond.
 * - `completed`: a handler already finished this event; acknowledge it (200).
 * - `busy`: another delivery holds an unfinished claim, or its state could not be read; answer with a
 *   retryable 5xx so Stripe tries again instead of the event being acknowledged unprocessed.
 */
export type StripeClaim = { kind: "claimed"; token: string | null } | { kind: "completed" } | { kind: "busy" }

/**
 * Atomically claim a Stripe event id before its handler runs. The insert is the lock: of two
 * simultaneous deliveries only one creates the row; the other hits the unique index (P2002) and must
 * not process. Fails open on a non-P2002 insert error: it is logged and the event is processed anyway
 * (token kept: the insert may have committed), which is safe because every handler is idempotent (this table is defence in depth,
 * never the only guard).
 * @param eventId the signed event's `id`
 * @param random injectable for tests; a value below the prune sample also purges expired ids
 * @returns whether to process, acknowledge as a duplicate, or ask Stripe to retry
 */
export async function claimStripeEvent(eventId: unknown, random: number = randomInt(1_000_000) / 1_000_000): Promise<StripeClaim> {
  if (typeof eventId !== "string" || !eventId) return { kind: "claimed", token: null }
  const token = randomUUID()
  try {
    await prisma.stripeEvent.create({ data: { id: eventId, processedAt: new Date(), claimToken: token } })
  } catch (e) {
    if (isP2002(e)) return resolveExistingClaim(eventId)
    // The insert may have committed before the error surfaced, so keep the token: complete/release are
    // keyed on it and are no-ops when no row carries it.
    logger.warn("[stripe-webhook] event claim failed; processing the event")
    return { kind: "claimed", token }
  }
  if (random < PRUNE_SAMPLE) {
    try {
      await prisma.stripeEvent.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - RETENTION_MS) } } })
    } catch {
      logger.warn("[stripe-webhook] event prune failed")
    }
  }
  return { kind: "claimed", token }
}

/**
 * Resolve a claim that already exists: take it over when its lease expired without completing (the
 * conditional update is atomic, so of several retries only one wins), acknowledge it when completed,
 * otherwise report it busy. A DB error is reported busy, never as a duplicate, so the delivery is retried.
 * @param eventId the already-claimed event id
 * @returns the claim outcome
 */
async function resolveExistingClaim(eventId: string): Promise<StripeClaim> {
  try {
    const now = new Date()
    const token = randomUUID()
    const { count } = await prisma.stripeEvent.updateMany({
      where: { id: eventId, completedAt: null, processedAt: { lt: new Date(now.getTime() - LEASE_MS) } },
      data: { processedAt: now, claimToken: token },
    })
    if (count === 1) return { kind: "claimed", token }
    const row = await prisma.stripeEvent.findUnique({ where: { id: eventId }, select: { completedAt: true } })
    return row?.completedAt ? { kind: "completed" } : { kind: "busy" }
  } catch {
    logger.warn("[stripe-webhook] event claim lookup failed; asking Stripe to retry")
    return { kind: "busy" }
  }
}

/**
 * Mark a claim completed after a 2xx result so it is never taken over. Only the claim's owner (matching
 * token) can complete it. Never throws: if it fails the lease just expires and a retry re-runs the
 * (idempotent) handler.
 * @param eventId the signed event's `id`
 * @param token the owning claim's token from {@link claimStripeEvent}; null (fail-open) skips the write
 */
export async function completeStripeEvent(eventId: unknown, token: string | null): Promise<void> {
  if (typeof eventId !== "string" || !eventId || !token) return
  try {
    await prisma.stripeEvent.updateMany({ where: { id: eventId, claimToken: token }, data: { completedAt: new Date() } })
  } catch {
    logger.warn("[stripe-webhook] event completion mark failed; a retry may re-run the handler")
  }
}

/**
 * Drop a claim so Stripe's retry of a failed delivery is processed. Only the claim's owner (matching
 * token) can release it. Never throws: a failed release must not mask the handler's own error.
 * @param eventId the signed event's `id`
 * @param token the owning claim's token from {@link claimStripeEvent}; null (fail-open) skips the write
 */
export async function releaseStripeEvent(eventId: unknown, token: string | null): Promise<void> {
  if (typeof eventId !== "string" || !eventId || !token) return
  try {
    await prisma.stripeEvent.deleteMany({ where: { id: eventId, claimToken: token } })
  } catch {
    logger.warn("[stripe-webhook] event claim release failed; a retry may be skipped")
  }
}
