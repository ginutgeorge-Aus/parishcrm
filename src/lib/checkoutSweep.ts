import { prisma } from "@/lib/prisma"

// How long an EXPIRED row keeps its (encrypted) staged payload after its
// Stripe session lapsed. Stripe retries a failed webhook delivery for up to
// ~3 days, so a paid confirmation that lands late (app down or restarting
// when Stripe first called) can still build the booking from the payload.
// After this window the payload is scrubbed. The window is measured from
// `expiredAt`, which the sweep stamps when it marks a row EXPIRED (and which a
// delayed-settlement `completed` delivery pushes forward). Rows that were
// EXPIRED before that column existed have `expiredAt` null; for those the
// window falls back to `expiresAt`, which the old sweep rewrote the same way.
export const PAYLOAD_GRACE_MS = 72 * 60 * 60 * 1000

// How long a COMPLETED row whose registration is linked keeps its staged payload (AUD-4-26).
export const LINKED_PAYLOAD_GRACE_MS = 60 * 60 * 1000

// Prisma filter for an EXPIRED new-registration ticket row that still holds
// its staged payload: a late paid confirmation can still claim it. Pay-now
// rows (registrationId set) are excluded here; see payNowLateClaimableWhere.
export const LATE_CLAIMABLE_WHERE = { status: "EXPIRED", registrationId: null, payload: { not: "" } } as const

/**
 * LATE_CLAIMABLE_WHERE bounded to PAYLOAD_GRACE_MS (#3369). Three uses in
 * stripeCheckout.ts share this one bound:
 * - reversal deferral (checkoutInFlight): a refund/dispute for a PaymentIntent whose
 *   completion never arrives must not 500 until the scrub for as long as the payload
 *   happens to be held (a late sweep keeps it past the window);
 * - the late-claim filter in completePaidCheckout, so a reversal acked past the
 *   window cannot be followed by a claim that books the refunded payment;
 * - the unpaid `checkout.session.completed` expiredAt push, so a delayed delivery
 *   cannot re-open the window of a row whose reversal was already acked.
 * Measured like the pay-now bound: `expiredAt`, or `expiresAt` for rows expired
 * before that column existed. No migration.
 * @param now epoch ms to measure the window from (default: current time)
 * @returns Prisma where fragment for an EXPIRED ticket row still inside the grace window
 */
export function ticketDeferralWhere(now: number = Date.now()) {
  return { ...LATE_CLAIMABLE_WHERE, OR: withinGraceWindow(now) }
}

/**
 * In-memory twin of ticketDeferralWhere's window: the row is still inside
 * PAYLOAD_GRACE_MS (measured from expiredAt, else expiresAt).
 * @param row the staged CheckoutSession expiry fields
 * @param now epoch ms to measure the window from (default: current time)
 * @returns whether the row's grace window is still open
 */
export function isWithinPayloadGrace(row: { expiresAt: Date; expiredAt?: Date | null }, now: number = Date.now()): boolean {
  return (row.expiredAt ?? row.expiresAt).getTime() >= now - PAYLOAD_GRACE_MS
}

/**
 * Prisma OR fragment shared by the pay-now and ticket bounds: inside the grace window.
 * @param now epoch ms to measure the window from
 * @returns the OR clauses over expiredAt (expiresAt for pre-column rows)
 */
function withinGraceWindow(now: number) {
  const cutoff = new Date(now - PAYLOAD_GRACE_MS)
  return [{ expiredAt: { gte: cutoff } }, { expiredAt: null, expiresAt: { gte: cutoff } }]
}

/**
 * Pay-now twin of LATE_CLAIMABLE_WHERE: an EXPIRED row tied to an existing
 * Registration. It holds no payload, so late completion needs nothing but the
 * registration itself. Bounded like the ticket path: only while `expiredAt`
 * (stamped when the sweep expired the row; `expiresAt` for rows expired before
 * that column existed) is within PAYLOAD_GRACE_MS, so guards that key off this
 * filter can lift.
 * @param now epoch ms to measure the window from (default: current time)
 * @returns Prisma where fragment for a still-claimable EXPIRED pay-now row
 */
export function payNowLateClaimableWhere(now: number = Date.now()) {
  return {
    status: "EXPIRED" as const,
    registrationId: { not: null },
    OR: withinGraceWindow(now),
  }
}

/**
 * In-memory twin of payNowLateClaimableWhere.
 * @param row the staged CheckoutSession fields
 * @param now epoch ms to measure the window from (default: current time)
 * @returns whether a paid delivery may still claim the EXPIRED pay-now row
 */
export function isPayNowLateClaimable(
  row: { status: string; registrationId: number | null; expiresAt: Date; expiredAt?: Date | null },
  now: number = Date.now(),
): boolean {
  return row.status === "EXPIRED" && row.registrationId != null && isWithinPayloadGrace(row, now)
}

/**
 * In-memory twin of LATE_CLAIMABLE_WHERE. Expiry only means "the Stripe
 * session lapsed by the clock", not "cannot have been paid": a late or
 * retried paid confirmation can still build the booking from the payload
 * while it is held (PAYLOAD_GRACE_MS).
 * @param row the staged CheckoutSession fields
 * @returns whether a paid delivery may still claim the EXPIRED row
 */
export function isLateClaimable(row: { status: string; registrationId: number | null; payload: string | null }): boolean {
  return row.status === "EXPIRED" && row.registrationId == null && !!row.payload
}

/**
 * Expire abandoned pay-now staging rows, then scrub the PII payload of rows
 * that an earlier run marked EXPIRED more than PAYLOAD_GRACE_MS ago (the
 * window runs from the moment of expiry, or from the last delayed-settlement
 * push of expiredAt, not from the original Stripe expiry). A row is OPEN only
 * until either the webhook completes it or its Stripe session lapses;
 * anything still OPEN past expiresAt was abandoned mid-checkout, or its paid
 * confirmation is late. Expiry keeps the payload so `completePaidCheckout`
 * can still claim the row when Stripe confirms late.
 * First retries the expiry of live fundraiser checkouts whose price went stale
 * (`expireStaleFundraiserCheckouts`, never throws), so a failed post-commit
 * expiry after a payment or quantity change does not stay payable.
 * Also blanks the payload of COMPLETED rows already linked to their registration (AUD-4-26).
 * @returns rows newly expired, rows whose payload was scrubbed, and stale
 *   fundraiser checkouts expired in Stripe
 */
export async function sweepExpiredCheckouts(): Promise<{ expired: number; scrubbed: number; staleFundraiser: number }> {
  // Dynamic: many modules import this file for its constants; keep Stripe out of them.
  const staleFundraiser = await (await import("@/lib/fundraiserCheckout")).expireStaleFundraiserCheckouts()
  const now = Date.now()
  // Scrub BEFORE expiring: a row this run newly marks EXPIRED (e.g. the sweep
  // was down for days, so expiresAt is long past) is then not scrubbed until
  // the next run, so a late paid delivery still gets at least one sweep
  // interval to claim it. Only rows already EXPIRED by an earlier run are
  // scrubbed here.
  const cutoff = new Date(now - PAYLOAD_GRACE_MS)
  const scrubbed = await prisma.checkoutSession.updateMany({
    where: {
      status: "EXPIRED",
      payload: { not: "" },
      // expiredAt null = EXPIRED before the column existed (expiresAt then held the expiry moment).
      OR: [{ expiredAt: { lt: cutoff } }, { expiredAt: null, expiresAt: { lt: cutoff } }],
    },
    data: { payload: "" },
  })
  const expired = await prisma.checkoutSession.updateMany({
    where: { status: "OPEN", expiresAt: { lt: new Date(now) } },
    // expiredAt records when the row became EXPIRED, so the payload grace window
    // above is measured from this moment, not from the (possibly days-old)
    // Stripe session expiry the sweep only noticed late. expiresAt stays as is.
    data: { status: "EXPIRED", expiredAt: new Date(now) },
  })
  // AUD-4-26: a COMPLETED row whose registration is linked (publicToken written) no longer needs its
  // encrypted staged copy. Rows still without a token keep it: the stranded-claim recovery reads it.
  const linked = await prisma.checkoutSession.updateMany({
    where: {
      status: "COMPLETED",
      publicToken: { not: null },
      payload: { not: "" },
      // completedAt can be null on older rows (`lt` skips null), so fall back to createdAt (#1099).
      OR: [
        { completedAt: { lt: new Date(now - LINKED_PAYLOAD_GRACE_MS) } },
        { completedAt: null, createdAt: { lt: new Date(now - LINKED_PAYLOAD_GRACE_MS) } },
      ],
    },
    data: { payload: "" },
  })
  return { expired: expired.count, scrubbed: scrubbed.count + linked.count, staleFundraiser }
}
