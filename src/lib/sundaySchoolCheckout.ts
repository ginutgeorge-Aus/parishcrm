import type Stripe from "stripe"
import { prisma } from "@/lib/prisma"
import { getStripe } from "@/lib/stripe"
import { sessionChargeMatches, toStripeAmount, STRIPE_CURRENCY } from "@/lib/stripeAmount"
import { notifyStripeAlert } from "@/lib/notifications"
import { logAuditTx } from "@/lib/audit"
import { paymentReference } from "@/lib/sundaySchoolPayment"

/** Stripe session/PaymentIntent metadata key that marks a Sunday School registration fee payment. */
export const SS_METADATA_KEY = "sundaySchoolRegistrationId"

/**
 * Stripe idempotency key for a registration's checkout. The first session and any retry of it share one key, so
 * Stripe returns the same session instead of a second payable one; a replacement for an expired session is keyed on
 * the expired session's id, so concurrent retries share one replacement.
 * @param registrationId the registration
 * @param replacing id of the expired session being replaced (omit for the first session)
 */
export function checkoutIdempotencyKey(registrationId: number, replacing?: string): string {
  return replacing ? `ss-reg-${registrationId}-after-${replacing}` : `ss-reg-${registrationId}-first`
}

/**
 * Whether a Checkout Session belongs to a Sunday School registration fee (so the event/fundraiser paths must skip it).
 * @param session the Stripe session from a webhook event
 */
export function isSundaySchoolSession(session: { metadata?: Record<string, string> | null }): boolean {
  return !!session.metadata?.[SS_METADATA_KEY]
}

/**
 * Create the Stripe Checkout Session for a registration's fee: one line, per-child price x child count.
 * @param reg the stored registration id and its server-computed per-child fee and child count
 * @param origin trusted return-URL origin (never from a request header)
 * @param idempotencyKey Stripe idempotency key (see {@link checkoutIdempotencyKey}); the params are deterministic so a repeat call returns the same session
 * @returns session id and hosted checkout URL
 */
export async function createSundaySchoolCheckoutSession(
  reg: { id: number; perChildCents: number; childCount: number },
  origin: string,
  idempotencyKey: string,
): Promise<{ id: string; url: string }> {
  const meta = { [SS_METADATA_KEY]: String(reg.id) }
  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    // Card only: a delayed method (bank debit) can leave a "complete" session whose payment later fails, with no path to retry.
    allowed_payment_method_types: ["card"],
    line_items: [{
      quantity: reg.childCount,
      price_data: {
        currency: STRIPE_CURRENCY,
        unit_amount: toStripeAmount(reg.perChildCents),
        product_data: { name: "Sunday School registration fee (per child)" },
      },
    }],
    success_url: `${origin}/sundayschoolform/success?paid=1`,
    cancel_url: `${origin}/sundayschoolform/success?paid=0&ref=${encodeURIComponent(paymentReference(reg.id))}&amt=${reg.perChildCents * reg.childCount}`,
    metadata: meta,
    payment_intent_data: { metadata: meta },
  }, { idempotencyKey })
  if (!session.url) throw new Error("Stripe returned no checkout URL")
  return { id: session.id, url: session.url }
}

/**
 * Webhook completion for a Sunday School fee payment: mark the registration PAID once, after checking the session
 * is the one we created and the charge matches the stored fee. Idempotent (a redelivery or a second event no-ops).
 * Never refunds: a mismatch or a missing row alerts ops and keeps the money for manual review, like the event flow.
 * @param session a paid Checkout Session carrying the Sunday School metadata
 * @returns the webhook result (always 200 once handled; a thrown DB error makes Stripe retry)
 */
export async function completeSundaySchoolPayment(session: Stripe.Checkout.Session): Promise<{ status: number }> {
  const id = Number(session.metadata?.[SS_METADATA_KEY])
  const reg = Number.isSafeInteger(id)
    ? await prisma.sundaySchoolRegistration.findUnique({
        where: { id }, select: { id: true, paymentStatus: true, feeCents: true, stripeSessionId: true },
      })
    : null
  if (!reg || reg.feeCents == null || reg.stripeSessionId !== session.id) {
    console.error(`Stripe webhook: paid Sunday School session ${session.id} matches no registration awaiting card payment; manual review needed`)
    await notifyStripeAlert(
      "Sunday School payment: no matching registration",
      `Session ${session.id}: a card payment settled but no Sunday School registration matches it (deleted, or the session id differs). Money retained; resolve manually.`,
    )
    return { status: 200 }
  }
  if (reg.paymentStatus === "PAID") return { status: 200 }
  if (!sessionChargeMatches(session, reg.feeCents)) {
    console.error(`Stripe webhook: Sunday School session ${session.id} amount/currency does not match registration ${reg.id}; not marked paid`)
    await notifyStripeAlert(
      "Sunday School payment: amount mismatch",
      `Session ${session.id}: charged ${session.amount_total} ${session.currency} but registration ${reg.id} expects ${reg.feeCents} cents. Not marked paid; resolve manually.`,
    )
    return { status: 200 }
  }
  const pi = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null
  // One transaction: the PAID flip never commits without its audit row (a retry would see PAID and skip the audit).
  await prisma.$transaction(async (tx) => {
    const res = await tx.sundaySchoolRegistration.updateMany({
      where: { id: reg.id, paymentStatus: "UNPAID" },
      data: { paymentStatus: "PAID", paymentMethod: "CARD", paymentRef: pi },
    })
    if (res.count > 0) await logAuditTx(tx, null, "SS_REGISTRATION_PAID_CARD", "SundaySchoolRegistration", reg.id, { feeCents: reg.feeCents })
  })
  return { status: 200 }
}
