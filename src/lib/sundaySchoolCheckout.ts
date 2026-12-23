import type Stripe from "stripe"
import { prisma } from "@/lib/prisma"
import { getStripe } from "@/lib/stripe"
import { sessionChargeMatches, toStripeAmount, roundCentsForCurrency, STRIPE_CURRENCY } from "@/lib/stripeAmount"
import { grossUpTotal } from "@/lib/cardFee"
import { getCardFeeConfig } from "@/lib/cardFeeSettings"
import { notifyStripeAlert } from "@/lib/notifications"
import { logAuditTx } from "@/lib/audit"
import { issuePayToken } from "@/lib/sundaySchoolPayToken"
import { MIN_CARD_TOTAL_CENTS } from "@/lib/sundaySchoolPayment"

/** Stripe session/PaymentIntent metadata key that marks a Sunday School registration fee payment. */
export const SS_METADATA_KEY = "sundaySchoolRegistrationId"
/** Session metadata key holding the card-fee surcharge (cents) added on top of the stored fee; absent means none. */
export const SS_SURCHARGE_KEY = "sundaySchoolSurchargeCents"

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
 * Anchor time for a replacement checkout's cancel-link token: the expired session's expiry, or the start of the current
 * UTC day if that is later. Day granularity keeps the Stripe params identical for concurrent retries under one key.
 * @param expiredAt when the expired session ended
 * @param now current time (injectable for tests)
 */
export function replacementTokenAnchor(expiredAt: Date, now: Date = new Date()): Date {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return new Date(Math.max(expiredAt.getTime(), dayStart))
}

/**
 * Create the Stripe Checkout Session for a registration's fee: per-child price x child count, plus a separate "Card processing fee" line when a surcharge applies.
 * @param reg the stored registration id, its server-computed per-child fee and child count, and its creation time (the
 *   cancel-link token is minted from it, so the params are byte-identical on every retry under one idempotency key)
 * @param origin trusted return-URL origin (never from a request header)
 * @param idempotencyKey Stripe idempotency key (see {@link checkoutIdempotencyKey}); the card-fee surcharge is appended before it is sent, because the params are deterministic only for a given surcharge
 * @returns session id and hosted checkout URL
 */
export async function createSundaySchoolCheckoutSession(
  reg: { id: number; perChildCents: number; childCount: number; createdAt?: Date },
  origin: string,
  idempotencyKey: string,
): Promise<{ id: string; url: string }> {
  // Same card minimum the submit action and settings enforce: a legacy CARD registration stored with a smaller fee must not reopen card checkout.
  if (reg.perChildCents < MIN_CARD_TOTAL_CENTS || reg.perChildCents * reg.childCount < MIN_CARD_TOTAL_CENTS) {
    throw new Error("Sunday School fee is below the card minimum")
  }
  // Card fee passed to the parent: exact gross-up so the church nets the registration fee (same rule as events).
  const netCents = reg.perChildCents * reg.childCount
  const cfg = await getCardFeeConfig()
  const surchargeCents = netCents > 0 ? roundCentsForCurrency(grossUpTotal(netCents, cfg.pct, cfg.fixedCents).feeCents) : 0
  // The surcharge rides in the metadata so the webhook checks the exact amount charged, immune to a later rate change.
  const meta: Record<string, string> = { [SS_METADATA_KEY]: String(reg.id), ...(surchargeCents > 0 ? { [SS_SURCHARGE_KEY]: String(surchargeCents) } : {}) }
  // Stripe rejects a reused key whose params differ. The surcharge changes the line items, so it joins the key: a rate
  // change (or this feature's first deploy) between a call and its retry starts a fresh key instead of an idempotency error.
  // Trade-off: if the first create succeeded but its session id was never stored and the fee then changed, the retry opens a
  // second session. The webhook only credits the session whose id is stored on the registration (completeSundaySchoolPayment),
  // so paying the orphan alerts ops and keeps the money for a manual refund; it can never mark the registration paid twice.
  const stripeKey = surchargeCents > 0 ? `${idempotencyKey}-fee${surchargeCents}` : idempotencyKey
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
    }, ...(surchargeCents > 0 ? [{
      quantity: 1,
      price_data: { currency: STRIPE_CURRENCY, unit_amount: toStripeAmount(surchargeCents), product_data: { name: "Card processing fee" } },
    }] : [])],
    success_url: `${origin}/sundayschoolform/success?paid=1`,
    // Only a signed token: the return page reads the fee and reference from the stored row, never from the URL.
    cancel_url: `${origin}/sundayschoolform/success?paid=0&t=${encodeURIComponent(issuePayToken(reg.id, reg.createdAt?.getTime()))}`,
    metadata: meta,
    payment_intent_data: { metadata: meta },
  }, { idempotencyKey: stripeKey })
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
        where: { id }, select: { id: true, status: true, paymentStatus: true, feeCents: true, stripeSessionId: true },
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
  // A rejected registration may not be turned into a paid one behind the reviewer's back: keep the money for a manual refund.
  if (reg.status === "REJECTED") {
    console.error(`Stripe webhook: Sunday School session ${session.id} paid for rejected registration ${reg.id}; not marked paid`)
    await notifyStripeAlert(
      "Sunday School payment: rejected registration",
      `Session ${session.id}: a card payment of ${session.amount_total} ${session.currency} settled for registration ${reg.id}, which staff rejected. Not marked paid; refund or reinstate it manually.`,
    )
    return { status: 200 }
  }
  const rawSurcharge = Number(session.metadata?.[SS_SURCHARGE_KEY] ?? 0)
  const surchargeCents = Number.isSafeInteger(rawSurcharge) && rawSurcharge >= 0 ? rawSurcharge : 0
  if (!sessionChargeMatches(session, reg.feeCents + surchargeCents)) {
    console.error(`Stripe webhook: Sunday School session ${session.id} amount/currency does not match registration ${reg.id}; not marked paid`)
    await notifyStripeAlert(
      "Sunday School payment: amount mismatch",
      `Session ${session.id}: charged ${session.amount_total} ${session.currency} but registration ${reg.id} expects ${reg.feeCents + surchargeCents} cents. Not marked paid; resolve manually.`,
    )
    return { status: 200 }
  }
  const pi = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null
  // One transaction: the PAID flip never commits without its audit row (a retry would see PAID and skip the audit).
  const flipped = await prisma.$transaction(async (tx) => {
    // Re-checks REJECTED in the write: staff may reject between the read above and this update.
    const res = await tx.sundaySchoolRegistration.updateMany({
      where: { id: reg.id, paymentStatus: "UNPAID", status: { not: "REJECTED" } },
      data: { paymentStatus: "PAID", paymentMethod: "CARD", paymentRef: pi },
    })
    if (res.count > 0) await logAuditTx(tx, null, "SS_REGISTRATION_PAID_CARD", "SundaySchoolRegistration", reg.id, { feeCents: reg.feeCents, surchargeCents })
    return res.count
  })
  if (flipped === 0) {
    // Nothing changed: either a concurrent delivery already marked it PAID (fine) or the row was rejected mid-flight (money held).
    const now = await prisma.sundaySchoolRegistration.findUnique({ where: { id: reg.id }, select: { paymentStatus: true } })
    if (now?.paymentStatus !== "PAID") {
      console.error(`Stripe webhook: Sunday School session ${session.id} paid for registration ${reg.id} but it could not be marked paid; manual review needed`)
      await notifyStripeAlert(
        "Sunday School payment: could not mark paid",
        `Session ${session.id}: a card payment of ${session.amount_total} ${session.currency} settled for registration ${reg.id}, but it was rejected or changed before it could be marked paid. Refund or reinstate it manually.`,
      )
    }
  }
  return { status: 200 }
}

/**
 * Webhook handling for `checkout.session.async_payment_failed` on a Sunday School fee: the money did not arrive. Card-only
 * checkout never emits this event today; it is defense in depth for a delayed method added later. The
 * registration stays UNPAID (that is true), but the failure is recorded in the audit log and ops are alerted so
 * someone follows up with the parent instead of the event vanishing. Idempotent for a PAID or unknown registration (no write).
 * @param session the failed Checkout Session carrying the Sunday School metadata
 */
export async function failSundaySchoolPayment(session: Stripe.Checkout.Session): Promise<{ status: number }> {
  const id = Number(session.metadata?.[SS_METADATA_KEY])
  const reg = Number.isSafeInteger(id)
    ? await prisma.sundaySchoolRegistration.findUnique({ where: { id }, select: { id: true, paymentStatus: true, stripeSessionId: true } })
    : null
  if (!reg || reg.stripeSessionId !== session.id) {
    console.error(`Stripe webhook: failed Sunday School session ${session.id} matches no registration; manual review needed`)
    await notifyStripeAlert("Sunday School payment: failure with no matching registration", `Session ${session.id} reported a failed payment but matches no Sunday School registration.`)
    return { status: 200 }
  }
  if (reg.paymentStatus === "PAID") return { status: 200 }
  await prisma.$transaction(async (tx) => {
    await logAuditTx(tx, null, "SS_REGISTRATION_PAYMENT_FAILED", "SundaySchoolRegistration", reg.id, { sessionId: session.id })
  })
  await notifyStripeAlert(
    "Sunday School payment: card payment failed",
    `Session ${session.id}: the card payment for registration ${reg.id} failed. It stays unpaid; contact the parent.`,
  )
  return { status: 200 }
}
