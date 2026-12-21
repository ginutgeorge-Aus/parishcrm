// Stripe glue for the event-payments flow. No `next/server` import here — a
// Jest test importing this module must not pull in a Next.js route (see
// `docs/reference-jest-nextserver-route-trap.md`). Anything request-specific
// (headers, IP) stays in the caller (`src/lib/actions/eventCheckout.ts`).
import { prisma } from "@/lib/prisma"
import { getStripe, STRIPE_API_VERSION } from "@/lib/stripe"
import { encrypt, decrypt } from "@/lib/crypto"
import { toCents } from "@/lib/formatting"
import { STRIPE_CURRENCY, sessionChargeMatches, toStripeAmount, roundCentsForCurrency, cardOnlyWhenSurcharged } from "@/lib/stripeAmount"
import { grossUpTotal } from "@/lib/cardFee"
import { getCardFeeConfig } from "@/lib/cardFeeSettings"
import { persistRegistration } from "@/lib/eventRegistrationPersist"
import type { PricedRegistration, EventWithTickets } from "@/lib/eventRegistrationPricing"
import { EVENT_CAPACITY_INCLUDE } from "@/lib/eventCapacityInclude"
import { notifyStripeAlert } from "@/lib/notifications"
import { completeSundaySchoolPayment, failSundaySchoolPayment, isSundaySchoolSession } from "@/lib/sundaySchoolCheckout"
import { completeFundraiserPayment, reverseFundraiserPayment } from "@/lib/fundraiserWebhook"
import { isP2002 } from "@/lib/validation"
import { recordWebhookVerificationFailure } from "@/lib/stripeWebhookAlert"
import { logger } from "@/lib/logger"
import { isDemoMode } from "@/lib/demoMode"
import { logAuditTx } from "@/lib/audit"
import { claimStripeEvent, completeStripeEvent, releaseStripeEvent } from "@/lib/stripeEventDedupe"
import {
  isLateClaimable,
  isPayNowLateClaimable,
  isWithinPayloadGrace,
  LATE_CLAIMABLE_WHERE,
  payNowLateClaimableWhere,
  ticketDeferralWhere,
} from "@/lib/checkoutSweep"
import type { Prisma } from "@/lib/generated/prisma/client"

// Money fields arrive as a Prisma Decimal from the DB, but callers may also
// pass a plain string/number (e.g. freshly parsed form input) — toCents()
// accepts all three.
type MoneyValue = Prisma.Decimal | string | number

// Stripe rejects `expires_at` under 30 minutes out — keep the staged
// CheckoutSession row's expiry aligned with the Stripe session's own expiry.
// 31 (not 30) min: a +1min buffer above Stripe's 30-min floor so network +
// processing latency can't land the value under the minimum by the time Stripe
// evaluates it, which would reject the CheckoutSession with InvalidRequestError.
const CHECKOUT_EXPIRY_MS = 31 * 60 * 1000

// Delayed/async settlement (e.g. BECS Direct Debit) can take several business
// days after `checkout.session.completed` first fires with an unsettled
// payment_status. While waiting, the staging row must survive the hourly
// sweep (checkoutSweep.ts) far longer than the normal 31-min checkout window
// — otherwise the sweep scrubs it before async_payment_succeeded arrives and
// the eventual PAID webhook silently no-ops. 10 days is a safe upper
// bound above Stripe's documented BECS settlement window.
const DELAYED_SETTLEMENT_EXPIRY_MS = 10 * 24 * 60 * 60 * 1000

// Per-ticket line items give a readable Stripe receipt, but their sum only
// equals priced.totalAmount when NO event-level discount applies. Tiered
// family pricing and the family fee waiver both set
// totalAmount BELOW the per-ticket sum while items keep the true unitPrice
// snapshot. Charging the per-ticket sum then would (a) overcharge the payer
// the discount and (b) fail the webhook amount-match (expectedCents uses
// totalAmount) → money taken, no registration created. Stripe Checkout
// forbids negative line items, so when a discount applies we collapse to a
// single summary line at the net total. The webhook's expectedCents
// (toCents(totalAmount) + surcharge) then always matches amount_total.
async function buildLineItemsAndSurcharge(
  event: { title: string; passCardFee: boolean; ticketTypes: { id: number; name: string }[] },
  items: Array<{ ticketTypeId: number; quantity: number; unitPrice: MoneyValue }>,
  netCents: number,
): Promise<{
  line_items: import("stripe").Stripe.Checkout.SessionCreateParams.LineItem[]
  surchargeCents: number
}> {
  const rawCents = items.reduce((sum, it) => sum + toCents(it.unitPrice) * it.quantity, 0)
  const line_items: import("stripe").Stripe.Checkout.SessionCreateParams.LineItem[] =
    rawCents === netCents
      ? // Drop $0 items (e.g. a free "Child" ticket in an otherwise-paid order):
        // Stripe Checkout rejects a line item with unit_amount 0. netCents > 0 here
        // (the caller 400s a free registration) and rawCents === netCents, so at
        // least one priced item survives — line_items is never left empty.
        items
          .filter((it) => toCents(it.unitPrice) > 0)
          .map((it) => {
            const tt = event.ticketTypes.find((t) => t.id === it.ticketTypeId)
            return {
              quantity: it.quantity,
              price_data: {
                currency: STRIPE_CURRENCY,
                unit_amount: toStripeAmount(toCents(it.unitPrice)),
                product_data: { name: `${event.title} — ${tt?.name ?? "Ticket"}` },
              },
            }
          })
      : [
          {
            quantity: 1,
            price_data: {
              currency: STRIPE_CURRENCY,
              unit_amount: toStripeAmount(netCents),
              product_data: { name: `${event.title} — Registration` },
            },
          },
        ]

  // Optionally pass the Stripe card fee to the registrant. Exact gross-up so the
  // church nets the ticket price. Bank-transfer path never reaches here.
  // net===0 (free/waived) → no fee. `surchargeCents` is snapshotted onto the
  // staging row below so the webhook matches against the exact amount charged
  // (immune to a rate/flag change in the checkout→webhook window).
  let surchargeCents = 0
  if (event.passCardFee && netCents > 0) {
    const cfg = await getCardFeeConfig()
    surchargeCents = roundCentsForCurrency(grossUpTotal(netCents, cfg.pct, cfg.fixedCents).feeCents)
    if (surchargeCents > 0) {
      line_items.push({
        quantity: 1,
        price_data: {
          currency: STRIPE_CURRENCY,
          unit_amount: toStripeAmount(surchargeCents),
          product_data: { name: "Card processing fee" },
        },
      })
    }
  }
  return { line_items, surchargeCents }
}

/** Failure result when an event has no public slug (staff-only), so no card checkout. */
export type CheckoutNotAvailable = { ok: false; status: 404; error: string }

/**
 * Return the event's public slug, or a 404-style result when it has none.
 * Card checkout return URLs live under /e/<slug>; a staff-only (slug-less)
 * event has no such page, so it must not reach Stripe with a `/e/null` URL.
 * Reachable only via a race or a stale link (publishing requires a slug).
 * @param event any object carrying the event slug
 * @returns `{ slug }` or a `{ ok: false, status: 404 }` result
 */
export function requireEventSlug(event: { slug: string | null }): { slug: string } | CheckoutNotAvailable {
  if (!event.slug) return { ok: false, status: 404, error: "Event not found" }
  return { slug: event.slug }
}

/**
 * Create the Stripe Checkout session for a new card registration.
 * @param event the published event with ticket types
 * @param priced server-priced registration
 * @param origin trusted return-URL origin
 * @returns the checkout URL, or a 404 result when the event has no slug
 */
export async function createEventCheckoutSession(
  event: EventWithTickets,
  priced: PricedRegistration,
  origin: string,
): Promise<{ url: string } | CheckoutNotAvailable> {
  const slugResult = requireEventSlug(event)
  if ("ok" in slugResult) return slugResult
  const { slug } = slugResult
  const stripe = getStripe()

  // Prices are recomputed server-side by validateAndPriceRegistration — never
  // trust client-sent amounts. Integer cents via toCents (no float math).
  const netCents = toCents(priced.totalAmount)

  // Line-item collapse (discount) + card-fee surcharge rules live in
  // buildLineItemsAndSurcharge — see its comment for why.
  const { line_items, surchargeCents } = await buildLineItemsAndSurcharge(event, priced.items, netCents)

  const expiresAt = new Date(Date.now() + CHECKOUT_EXPIRY_MS)
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items,
    ...cardOnlyWhenSurcharged(surchargeCents),
    expires_at: Math.floor(expiresAt.getTime() / 1000),
    success_url: `${origin}/e/${slug}/success?token={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/e/${slug}?canceled=1`,
    // Tag both the session and the PaymentIntent so charge.* webhook events and
    // Stripe→CRM reconciliation/support lookups can resolve the event.
    metadata: { eventSlug: slug, eventId: String(event.id) },
    payment_intent_data: {
      metadata: { eventSlug: slug, eventId: String(event.id) },
    },
  })
  if (!session.url) {
    const err = new Error("Stripe returned no checkout URL")
    if (await expireOrphanSession(stripe, session.id)) markNoPayableSession(err)
    throw err
  }

  // Stage the priced registration ENCRYPTED — this row holds full registrant
  // PII (name, email, attendee names/answers) until the webhook confirms
  // payment and persists the real Registration (Task 5/6).
  try {
    await prisma.checkoutSession.create({
      data: {
        stripeSessionId: session.id,
        eventId: event.id,
        payload: encrypt(JSON.stringify(priced)),
        totalAmount: priced.totalAmount,
        surchargeCents,
        expiresAt,
      },
    })
  } catch (e) {
    // No staging row means a payment on this session could never be matched
    // to a registration. Close the Stripe page so it cannot be paid.
    if (await expireOrphanSession(stripe, session.id)) markNoPayableSession(e)
    throw e
  }

  return { url: session.url }
}

// Errors thrown by createEventCheckoutSession after the Stripe session was confirmed expired:
// no payable session exists, so the caller may hand the form nonce back.
const noPayableSession = new WeakSet<object>()

function markNoPayableSession(e: unknown): void {
  if (typeof e === "object" && e !== null) noPayableSession.add(e)
}

/**
 * Whether a failure from `createEventCheckoutSession` left no payable Stripe session
 * (the session was created, then confirmed expired), so the form nonce can be released.
 * @param e the caught error
 */
export function leftNoPayableSession(e: unknown): boolean {
  return typeof e === "object" && e !== null && noPayableSession.has(e)
}

// Best effort: a failure here must not mask the error that brought us here.
// Returns true only when Stripe confirmed the session is expired (no longer payable).
async function expireOrphanSession(stripe: ReturnType<typeof getStripe>, sessionId: string): Promise<boolean> {
  try {
    await stripe.checkout.sessions.expire(sessionId)
    return true
  } catch (err) {
    console.error(`Stripe checkout: could not expire orphan session ${sessionId}`, err)
    return false
  }
}

// Pay-now for an EXISTING PENDING registration (reached from the payment-reminder
// success page). Unlike createEventCheckoutSession this does NOT stage new
// registrant PII — the Registration already exists — so payload is "". The
// staging row carries registrationId; the webhook marks THAT registration PAID.
// The registration is no longer awaiting payment (settled, cancelled, or its
// prior checkout already paid) — caller maps this to a 400.
export class RegistrationNotPayableError extends Error {}

// Reuse a prior open session only if the payer still has time to finish it.
const REUSE_MIN_REMAINING_MS = 5 * 60 * 1000

/**
 * Create (or reuse) the Stripe Checkout session for an existing PENDING registration.
 * @param event event with slug + ticket types
 * @param registration the pending registration
 * @param origin trusted return-URL origin
 * @returns the checkout URL, or a 404 result when the event has no slug
 */
export async function createExistingRegistrationCheckoutSession(
  event: { id: number; slug: string | null; title: string; passCardFee: boolean; ticketTypes: { id: number; name: string }[] },
  registration: {
    id: number
    publicToken: string
    totalAmount: MoneyValue
    items: { ticketTypeId: number; quantity: number; unitPrice: MoneyValue }[]
  },
  origin: string,
): Promise<{ url: string } | CheckoutNotAvailable> {
  const slugResult = requireEventSlug(event)
  if ("ok" in slugResult) return slugResult
  const { slug } = slugResult
  const stripe = getStripe()
  const netCents = toCents(registration.totalAmount)
  const { line_items, surchargeCents } = await buildLineItemsAndSurcharge(event, registration.items, netCents)

  // two concurrent pay-now requests (two tabs, reminder link + button)
  // must not each open a payable session for one registration. The no-op
  // UPDATE row-locks the still-PENDING registration so requests serialize;
  // the loser then finds the winner's staged session and reuses it. The
  // Stripe calls sit inside the tx on purpose — the lock must span them.
  // AUD-6-10 (accepted): each in-flight pay-now holds one pool connection for
  // its Stripe round trips, capped by the 20 s tx timeout. A Postgres advisory
  // lock would pin a connection just the same, and calling Stripe outside any
  // lock reopens the two-payable-sessions race. Fine at one church's volume;
  // revisit with a lease column if pay-now concurrency ever nears the pool size.
  let createdSessionId: string | null = null
  try {
    return await prisma.$transaction(async (tx) => {
      const locked = await tx.registration.updateMany({
        where: { id: registration.id, paymentStatus: "PENDING" },
        data: { paymentStatus: "PENDING" },
      })
      if (locked.count === 0) throw new RegistrationNotPayableError()
      // Check EVERY open row, not just the newest — requests before this fix
      // could stage several for one registration. Leave at most one payable.
      // One query (one snapshot) also picks up a row a webhook has claimed
      // (OPEN→COMPLETED) but not yet settled onto the registration (no token):
      // that payment is in flight. A row claimed just after this snapshot still
      // reads OPEN here, but Stripe reports it `complete` below.
      const priors = await tx.checkoutSession.findMany({
        where: {
          registrationId: registration.id,
          OR: [{ status: "OPEN" }, { status: "COMPLETED", publicToken: null }],
        },
        orderBy: { createdAt: "desc" },
        select: { stripeSessionId: true, surchargeCents: true },
      })
      const live = await Promise.all(priors.map((p) => stripe.checkout.sessions.retrieve(p.stripeSessionId)))
      // A session staged under a different card-fee surcharge (fee flag or settings changed since) must not be
      // reused: its amount would disagree with the fee the success page previews.
      const staleFee = new Set(priors.filter((p) => p.surchargeCents !== surchargeCents).map((p) => p.stripeSessionId))
      // Paid, but checkout.session.completed not processed yet — a second
      // session would be a second charge. Expire every still-open one first so
      // no tab stays payable alongside it.
      const paid = live.some((sess) => sess.status === "complete")
      const open = live.filter((sess) => sess.status === "open")
      const reuse = paid
        ? undefined
        : open.find((sess) => sess.url && !staleFee.has(sess.id) && sess.expires_at * 1000 - Date.now() > REUSE_MIN_REMAINING_MS)
      // Near expiry, a stale fee, or an older duplicate — expire so it can't also be paid.
      for (const sess of open) {
        if (sess !== reuse) await stripe.checkout.sessions.expire(sess.id)
      }
      if (paid) throw new RegistrationNotPayableError()
      if (reuse?.url) return { url: reuse.url }

      const expiresAt = new Date(Date.now() + CHECKOUT_EXPIRY_MS)
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items,
        ...cardOnlyWhenSurcharged(surchargeCents),
        expires_at: Math.floor(expiresAt.getTime() / 1000),
        success_url: `${origin}/e/${slug}/success?token={CHECKOUT_SESSION_ID}`,
        // Cancel returns to THIS registration's pending success page (bank details +
        // pay-now button), not the blank registration form.
        cancel_url: `${origin}/e/${slug}/success?ref=${registration.publicToken}`,
        metadata: { eventSlug: slug, eventId: String(event.id) },
        payment_intent_data: { metadata: { eventSlug: slug, eventId: String(event.id) } },
      })
      createdSessionId = session.id
      if (!session.url) throw new Error("Stripe returned no checkout URL")

      await tx.checkoutSession.create({
        data: {
          stripeSessionId: session.id,
          eventId: event.id,
          registrationId: registration.id,
          payload: "",
          totalAmount: registration.totalAmount,
          surchargeCents,
          expiresAt,
        },
      })

      return { url: session.url }
    }, { timeout: 20_000 })
  } catch (e) {
    // The tx failed (e.g. timed out on slow Stripe calls) after a session was
    // created — it has no staging row, so expire it rather than leave it payable.
    if (createdSessionId) {
      await expireOrphanSession(stripe, createdSessionId)
    }
    throw e
  }
}

let apiVersionWarned = false

/**
 * Warns once per process when the webhook endpoint's api_version differs from
 * the version this app's types assume: payload fields may have changed and
 * registrations could silently stop completing. Fix = recreate the endpoint.
 */
function warnOnApiVersionMismatch(eventVersion: string | null | undefined): void {
  if (apiVersionWarned || !eventVersion || eventVersion === STRIPE_API_VERSION) return
  apiVersionWarned = true
  console.warn(`Stripe webhook api_version ${eventVersion} differs from app ${STRIPE_API_VERSION} — recreate the endpoint at ${STRIPE_API_VERSION}`)
}

// Verifies + routes Stripe webhook deliveries for the event-payments flow.
// Signature verification gates everything; the raw body is never logged (it
// could appear in an error from a malformed/forged request).
//
// Church policy: NO ticket refunds ([[project-no-ticket-refunds]]). The three
// "charged but undelivered" safety paths keep the money and emit an ops signal
// (console.error) for a human to resolve — never stripe.refunds.create.
// Stripe-side reversals (charge.refunded full / charge.dispute.created) still
// flip the Registration to CANCELLED so the seat frees; those REACT to a
// reversal done in Stripe, they don't issue one.
export async function handleStripeWebhook(
  rawBody: string,
  signature: string | null,
): Promise<{ status: number }> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret?.trim()) {
    // Own-side misconfig, not routine bad traffic: an unset/corrupt webhook
    // secret 400s EVERY delivery (checkout.completed, refund, dispute) with no
    // app-level signal — registrations silently stop completing. Log it
    // loud, like the sibling secret-gated cron entrypoints.
    console.error("STRIPE_WEBHOOK_SECRET unset/corrupt — all webhook deliveries will 400")
    if (signature) {
      logger.warn("[stripe-webhook] signature verification failed", { reason: "secret_unset" })
      recordWebhookVerificationFailure(true)
    }
    return { status: 400 }
  }
  if (!signature) return { status: 400 } // routine bad/forged traffic — never log

  const stripe = getStripe()
  let event: import("stripe").Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, secret)
  } catch {
    // One structured line per failure: no body, no header value, no secret. warn, not error: error persists an ErrorLog row, and this endpoint is unauthenticated.
    logger.warn("[stripe-webhook] signature verification failed", { reason: "bad_signature" })
    recordWebhookVerificationFailure(true)
    return { status: 400 }
  }
  // AUD-4-22: in production, a signed event whose mode disagrees with the configured
  // Stripe key (e.g. a test-mode event on a live key) must not mark registrations
  // PAID with no money received. Ack with 200 so Stripe does not retry it for 3 days.
  // A self-hoster running consistently on test keys (key and event both test) is
  // unaffected, and so is the demo deployment.
  const liveKey = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "")
  if (process.env.NODE_ENV === "production" && !isDemoMode() && event.livemode !== liveKey) {
    logger.warn("[stripe-webhook] ignoring event whose mode does not match STRIPE_SECRET_KEY", { type: event.type, id: event.id, livemode: event.livemode })
    return { status: 200 }
  }
  warnOnApiVersionMismatch(event.api_version)

  // #68: claim the event id (insert) before the handler runs so two simultaneous deliveries of one
  // event cannot both process it. A failed attempt (throw or non-2xx) releases the claim so
  // Stripe's retry is processed.
  const claim = await claimStripeEvent(event.id)
  if (claim.kind === "completed") {
    logger.info("[stripe-webhook] ignoring already-processed event", { type: event.type, id: event.id })
    return { status: 200 }
  }
  // Another delivery holds an unfinished claim (or its state is unreadable): never acknowledge work
  // that may not complete. 503 keeps Stripe's retry schedule alive.
  if (claim.kind === "busy") {
    logger.info("[stripe-webhook] event claim in flight; asking Stripe to retry", { type: event.type, id: event.id })
    return { status: 503 }
  }
  let result: { status: number }
  try {
    result = await dispatchStripeEvent(event)
  } catch (e) {
    await releaseStripeEvent(event.id, claim.token)
    throw e
  }
  if (result.status < 200 || result.status >= 300) await releaseStripeEvent(event.id, claim.token)
  else await completeStripeEvent(event.id, claim.token)
  return result
}

/**
 * Run the handler for one verified, non-duplicate Stripe event.
 * @param event the signature-verified event
 * @returns the webhook result
 */
async function dispatchStripeEvent(event: import("stripe").Stripe.Event): Promise<{ status: number }> {
  // Payment Links (e.g. offertory) share this Stripe account and endpoint.
  // Event checkouts are always created via sessions.create, never a Payment
  // Link, so skip them for every session-scoped event before any DB work.
  if (event.type.startsWith("checkout.session.")) {
    const linkSession = event.data.object as import("stripe").Stripe.Checkout.Session
    if (linkSession.payment_link) {
      console.info(`Stripe webhook: ignoring Payment Link session ${linkSession.id} (${event.type})`)
      return { status: 200 }
    }
  }

  // Sunday School registration fees have their own tiny record path: no staging row, so none of the
  // event/fundraiser handling below applies. Every session-scoped event for one is settled here.
  if (event.type.startsWith("checkout.session.")) {
    const ssSession = event.data.object as import("stripe").Stripe.Checkout.Session
    if (isSundaySchoolSession(ssSession)) {
      // Only a settled payment counts: an unpaid `completed` (delayed method) waits for async_payment_succeeded.
      const settles = event.type === "checkout.session.async_payment_succeeded"
        || (event.type === "checkout.session.completed" && ssSession.payment_status === "paid")
      // Defense in depth: Sunday School checkout is card-only, so Stripe never sends async_payment_failed today (a declined card
      // is retried inside Stripe's page and a lapsed session is retried from the cancel link). Kept for if a delayed method is ever enabled.
      if (event.type === "checkout.session.async_payment_failed") return failSundaySchoolPayment(ssSession)
      return settles ? completeSundaySchoolPayment(ssSession) : { status: 200 }
    }
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as import("stripe").Stripe.Checkout.Session
      // Delayed/async methods (e.g. BECS Direct Debit) fire `completed` with
      // payment_status unpaid|processing BEFORE money clears, then later fire
      // async_payment_succeeded|failed. Only an instantly-settled (card)
      // session is 'paid' here — persist only then.
      if (session.payment_status !== "paid") {
        // A live PaymentIntent is still in flight for this row — protect it
        // from the hourly sweep so it survives until settlement
        // resolves, however many days that takes. Idempotent. An OPEN row gets
        // its expiry pushed out. An EXPIRED row that still holds its payload
        // (this delivery arrived after the sweep) keeps its EXPIRED status
        // (never resurrected: it stays out of the OPEN-only paths and cannot
        // be re-swept) and only gets expiredAt pushed out, which moves the
        // sweep's 72h payload scrub window so it cannot wipe the payload
        // before settlement. Only a row still inside PAYLOAD_GRACE_MS is
        // pushed (#3369): past it a refund/dispute may already have been
        // acked, so re-opening the window would let a later paid delivery
        // book a refunded payment.
        const pushed = new Date(Date.now() + DELAYED_SETTLEMENT_EXPIRY_MS)
        await prisma.checkoutSession.updateMany({
          where: { stripeSessionId: session.id, status: "OPEN" },
          data: { expiresAt: pushed },
        })
        await prisma.checkoutSession.updateMany({
          where: { stripeSessionId: session.id, OR: [ticketDeferralWhere(), payNowLateClaimableWhere()] },
          data: { expiredAt: pushed },
        })
        return { status: 200 }
      }
      return completePaidCheckout(session)
    }
    case "checkout.session.async_payment_succeeded":
      return completePaidCheckout(event.data.object as import("stripe").Stripe.Checkout.Session)
    case "checkout.session.async_payment_failed": {
      // Debit failed — the staged PII must not persist. Mark the row terminal
      // and scrub now (the sweep's 72h payload grace is only for a payment
      // that may still succeed). Idempotent: only an OPEN row, or an EXPIRED
      // row the sweep left holding its payload (this delivery arrived late),
      // matches. COMPLETED rows are never touched.
      const session = event.data.object as import("stripe").Stripe.Checkout.Session
      await prisma.checkoutSession.updateMany({
        where: { stripeSessionId: session.id, OR: [{ status: "OPEN" }, LATE_CLAIMABLE_WHERE] },
        data: { status: "EXPIRED", payload: "" },
      })
      return { status: 200 }
    }
    case "checkout.session.expired":
      return releaseExpiredCheckout((event.data.object as import("stripe").Stripe.Checkout.Session).id)
    case "charge.dispute.closed":
      return handleDisputeClosed(event.data.object as import("stripe").Stripe.Dispute)
    case "charge.refunded": {
      const charge = event.data.object as import("stripe").Stripe.Charge
      // Only a FULL refund cancels the seat. A partial refund is an edge that
      // needs a human look (church refunds are all-or-nothing) — signal, no cancel.
      if (charge.amount_refunded >= charge.amount) {
        return cancelRegistrationByPaymentIntent(piOf(charge.payment_intent), "refund")
      } else {
        console.error(`Stripe webhook: partial refund on charge ${charge.id}; no cancel, manual review`)
        const partialPi = piOf(charge.payment_intent)
        const fundraiserPayment = partialPi
          ? await prisma.fundraiserPayment.findUnique({ where: { stripePaymentRef: partialPi }, select: { id: true, entryId: true } })
          : null
        if (fundraiserPayment) {
          await notifyStripeAlert(
            "fundraiser card payment: partial refund",
            `Charge ${charge.id}: partial refund (${charge.amount_refunded} of ${charge.amount}) on fundraiser entry ${fundraiserPayment.entryId}. The payment is unchanged in the app, which cannot reduce an Online payment. Reconcile it outside the app: see "Reconciling a partial refund or a lost dispute" in the fundraiser docs.`,
          )
        } else {
          await notifyStripeAlert(
            "partial refund — no auto-cancel",
            `Charge ${charge.id}: partial refund (${charge.amount_refunded} of ${charge.amount}). Seat left active; church refunds are all-or-nothing — review manually.`,
          )
        }
      }
      return { status: 200 }
    }
    case "charge.dispute.created": {
      const dispute = event.data.object as import("stripe").Stripe.Dispute
      return cancelRegistrationByPaymentIntent(piOf(dispute.payment_intent), "dispute")
    }
    default:
      return { status: 200 } // unhandled event type
  }
}

// Stripe expired the Checkout Session (24h lapse or merchant expire): it can
// never be paid now, so release the hold immediately instead of waiting for the
// hourly sweep. Staged ticket rows hold seats while OPEN; a pay-now row's
// registration stays PENDING (the payer can start a new checkout). Scrubs the
// staged PII. Idempotent: only an OPEN row matches, so a replay, a row the sweep
// already expired, or a COMPLETED row is untouched. Never issues a refund.
async function releaseExpiredCheckout(sessionId: string): Promise<{ status: number }> {
  await prisma.checkoutSession.updateMany({
    where: { stripeSessionId: sessionId, status: "OPEN" },
    data: { status: "EXPIRED", expiredAt: new Date(), payload: "" },
  })
  return { status: 200 }
}

// Dispute resolved. Policy: no ticket refunds, and charge.dispute.created already
// cancelled the seat. Lost (or any non-won outcome): money is gone, the cancel stands,
// nothing to do. Won: the money returns, but the seat may have been resold, so do NOT
// auto-reinstate; alert ops to reinstate by hand if the seat is still free. Replays
// re-alert at most (ops signal only, no state change).
async function handleDisputeClosed(dispute: import("stripe").Stripe.Dispute): Promise<{ status: number }> {
  if (dispute.status !== "won") return { status: 200 }
  const pi = piOf(dispute.payment_intent)
  // Durable fallback: notifyStripeAlert is best-effort and silent when no owner email is set.
  console.error(`Stripe webhook: dispute ${dispute.id} on PI ${pi ?? "unknown"} was won; no auto-reinstate, manual review`)
  await notifyStripeAlert(
    "dispute won — manual review",
    `Dispute ${dispute.id} on PaymentIntent ${pi ?? "unknown"} was won, so the funds return. If charge.dispute.created cancelled a ticket registration, it stays CANCELLED (its seat may have been resold): reinstate it by hand if the seat is still free. If no registration was cancelled, there is nothing to do. A fundraiser payment is unchanged by a dispute: nothing to reinstate.`,
  )
  return { status: 200 }
}

// A COMPLETED claim younger than this may still be mid-persist in another
// delivery, so it is never reopened.
const STRANDED_CLAIM_MS = 2 * 60 * 1000

/** A COMPLETED tokenless checkout older than this is settled for reversal handling (matches the success page). */
const REVERSAL_SETTLE_MS = 10 * 60 * 1000

/**
 * Cut-off time: a COMPLETED claim stamped before this is old enough to be stranded.
 * @returns the cut-off Date
 */
function strandedCutoff(): Date {
  return new Date(Date.now() - STRANDED_CLAIM_MS)
}

/**
 * #1227: whether a COMPLETED row with no publicToken was claimed so recently
 * that the winning delivery may still be persisting. Acking such a row would
 * let the dispatcher mark this event completed, so a later winner failure could
 * never be recovered by a redelivery. Callers return a retryable status instead.
 * @param staging the staged CheckoutSession fields
 * @returns true when the claim is young and the winner has not written its token
 */
function isClaimInFlight(staging: {
  status: string
  publicToken?: string | null
  completedAt?: Date | null
}): boolean {
  return staging.status === "COMPLETED" && !staging.publicToken && !!staging.completedAt && staging.completedAt >= strandedCutoff()
}

/**
 * AUD-4-17: whether a COMPLETED staging row with no token is a claim that
 * never got as far as saving a registration (restart between claim and save).
 * Needs a held payload, no pay-now registration, and an old completedAt.
 * @param staging the staged CheckoutSession fields
 * @returns true when the row can safely be reopened and re-run
 */
function isStrandedClaim(staging: {
  registrationId?: number | null
  payload?: string | null
  completedAt?: Date | null
}): boolean {
  return isRecoverableClaimShape(staging) && !!staging.completedAt && staging.completedAt < strandedCutoff()
}

/**
 * AUD-4-17: whether a COMPLETED row still holds what recovery needs (payload,
 * no pay-now registration), ignoring how old the claim is.
 * @param staging the staged CheckoutSession fields
 * @returns true when recovery is possible now or once the claim ages
 */
function isRecoverableClaimShape(staging: {
  registrationId?: number | null
  payload?: string | null
  completedAt?: Date | null
}): boolean {
  return staging.registrationId == null && !!staging.payload && !!staging.completedAt
}

/**
 * Staging row already claimed (or terminal) by a prior delivery. Handles the
 * crash-recovery token backfill, the stranded-claim reopen (AUD-4-17) and the
 * EXPIRED-after-paid alert; every other terminal status is a benign
 * already-handled redelivery. Split out of completePaidCheckout to keep that
 * function's cognitive complexity in check.
 * @param session the Stripe Checkout Session
 * @param staging the staged CheckoutSession fields
 * @returns the webhook result (500 asks Stripe to redeliver)
 */
async function handleNonOpenStaging(
  session: import("stripe").Stripe.Checkout.Session,
  staging: {
    id: number
    status: import("@/lib/generated/prisma/client").CheckoutStatus
    publicToken: string | null
    eventId: number
    registrationId?: number | null
    payload?: string | null
    completedAt?: Date | null
  },
): Promise<{ status: number }> {
  // Crash-recovery: a prior pass claimed COMPLETED and persisted the
  // registration, but the process died before the publicToken write (that
  // write is not inside persistRegistration's transaction), leaving a
  // COMPLETED row with no token. Stripe redelivers and lands here. Recover
  // idempotently by matching this session's PaymentIntent to its registration
  // and backfilling the token so the success page can resolve it. A
  // genuine withheld-token duplicate never reaches this branch — it's
  // terminalized UNFULFILLED, not COMPLETED — so no registration for this PI
  // means a real anomaly worth an ops signal, not the benign dup case.
  if (staging.status === "COMPLETED" && !staging.publicToken) {
    const pi = piOf(session.payment_intent)
    const reg = pi
      ? await prisma.registration.findFirst({
          where: { paymentRef: pi, eventId: staging.eventId },
          select: { publicToken: true },
        })
      : null
    if (reg) {
      await prisma.checkoutSession.update({
        where: { id: staging.id },
        data: { publicToken: reg.publicToken },
      })
    } else if (isStrandedClaim(staging)) {
      // AUD-4-17: the claim was written but the process died before any
      // registration was saved, and the payload is still held. Put the row
      // back to OPEN and run the normal path again. The conditional update
      // lets only one concurrent redelivery win the reopen.
      const reopened = await prisma.checkoutSession.updateMany({
        where: { id: staging.id, status: "COMPLETED", publicToken: null, completedAt: { lt: strandedCutoff() } },
        data: { status: "OPEN", completedAt: null, expiresAt: new Date(Date.now() + CHECKOUT_EXPIRY_MS), expiredAt: null },
      })
      if (reopened.count === 0) return { status: 500 } // another delivery changed it; retry
      // Known limitation: if a registration WAS saved but its token write
      // failed, and that registration was later deleted (so the PaymentIntent
      // lookup above finds nothing), this re-creates it. The only delete path
      // (resetEventRegistrations) refuses while a COMPLETED checkout or a
      // registration with a paymentRef exists, and anonymisation keeps
      // paymentRef, so the app cannot produce this state; only a manual DB
      // delete could.
      return completePaidCheckout(session)
    } else if (isRecoverableClaimShape(staging)) {
      // Claim is too young to tell "mid-persist elsewhere" from "stranded".
      // Ask Stripe to redeliver after the window instead of acking and
      // losing the recovery. No alert: this is not yet an anomaly.
      return { status: 500 }
    } else if (isClaimInFlight(staging)) {
      // #1227: pay-now claim (no payload) still young: the winner may be
      // mid-write. Retry after the window rather than alerting or acking.
      return { status: 500 }
    } else {
      console.error(
        `Stripe webhook: COMPLETED session ${session.id} has no publicToken and no registration matches its PaymentIntent ${pi ?? "?"}; success page cannot resolve it, manual review needed`,
      )
      await notifyStripeAlert(
        "completed checkout missing its registration token",
        `Session ${session.id}: COMPLETED with no publicToken and no registration matches its PaymentIntent. The success page can't resolve it; resolve manually.`,
      )
    }
    return { status: 200 }
  }
  // COMPLETED/UNFULFILLED is a benign already-claimed redelivery race — that
  // outcome already signalled ops (or succeeded) on its own first pass, so
  // stay quiet. EXPIRED is different: only an EXPIRED row that cannot be
  // claimed late gets here (payload already scrubbed after the sweep's grace
  // window, or a pay-now row), and a paid webhook has now arrived for a row
  // with no Registration and no PII left to recover it from. Money
  // is retained (no-refund policy) — that must not be a silent 200.
  if (staging.status === "EXPIRED") {
    console.error(
      `Stripe webhook: paid session ${session.id} matched an already-EXPIRED staging row; no registration exists, money retained, manual review needed`,
    )
    // A pay-now row points at an EXISTING registration that was never marked
    // PAID; a new-registration row has none at all. Word the alert to match.
    await notifyStripeAlert(
      "charged but no registration — checkout already expired",
      staging.registrationId == null
        ? `Session ${session.id}: payment settled after the staging row had already expired. No registration was created for this payment. Money retained; resolve manually.`
        : `Session ${session.id}: pay-now payment settled after the staging row had already expired. Registration ${staging.registrationId} was NOT marked PAID. Money retained; mark it paid manually.`,
    )
  }
  return { status: 200 }
}

// Defense-in-depth: the amount Stripe actually charged must equal the total
// we priced server-side (net price + the surcharge snapshotted on the staging
// row at checkout — 0 when not surcharged). line_items are server-set (never
// payer-mutable), so a mismatch should be unreachable — but if it ever drifts,
// do NOT create a registration. Money is retained (no-refund policy); ops
// resolves manually. Row is already COMPLETED so Stripe won't redeliver. Using
// the stored snapshot — not a live recompute — means a fee-rate or passCardFee
// change between checkout and webhook can never falsely reject a correct charge.
// Returns null when the charge matches (caller should proceed).
async function rejectOnAmountMismatch(
  session: import("stripe").Stripe.Checkout.Session,
  staging: { id: number; surchargeCents: number },
  priced: PricedRegistration,
  paymentIntent: string | null,
): Promise<{ status: number } | null> {
  const expectedCents = toCents(priced.totalAmount) + staging.surchargeCents
  if (sessionChargeMatches(session, expectedCents)) return null

  console.error(
    `Stripe webhook: amount mismatch (charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)}) for PI ${paymentIntent ?? "?"}; no registration, money retained, manual review needed`,
  )
  await notifyStripeAlert(
    "amount mismatch — money retained",
    `Charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)} for PI ${paymentIntent ?? "?"} (session ${session.id}). No registration created.`,
  )
  // Terminal: no registration was created and none will be. Mark the row
  // UNFULFILLED so the success page tells the customer explicitly instead
  // of "being finalised" forever. Payload is kept — ops needs it to
  // resolve the retained payment manually.
  await prisma.checkoutSession.update({ where: { id: staging.id }, data: { status: "UNFULFILLED" } })
  return { status: 200 }
}

/**
 * AUD-4-23: a paid pay-now checkout whose registration was deleted. Marks the
 * row UNFULFILLED, then sends one specific ops alert (suppressed only when
 * another delivery already settled it; a row lost to the sweep still alerts); money is retained (no-refund policy). A DB error
 * propagates so Stripe retries.
 * @param session the Stripe Checkout Session
 * @param staging the staged row (id used)
 * @returns 200 so Stripe stops retrying
 */
async function terminalizeDeletedPayNowRegistration(
  session: import("stripe").Stripe.Checkout.Session,
  staging: { id: number },
): Promise<{ status: number }> {
  const paymentIntent = piOf(session.payment_intent)
  console.error(
    `Stripe webhook: paid pay-now session ${session.id} (PI ${paymentIntent ?? "?"}) has no registration and no payload; registration was deleted, money retained, manual review needed`,
  )
  // Settle the row first: a transient DB error here propagates (Stripe
  // retries) before any alert goes out, so ops is never alerted per retry.
  const settled = await prisma.checkoutSession.updateMany({
    where: { id: staging.id, status: "OPEN" },
    data: { status: "UNFULFILLED", completedAt: new Date() },
  })
  // Lost the OPEN-only update: re-read. Only a delivery that already settled
  // it (UNFULFILLED) owns the alert; any other state (e.g. the sweep expired
  // the row after our read) still needs the ops email.
  const alreadySettled =
    settled.count === 0 &&
    (await prisma.checkoutSession.findUnique({ where: { id: staging.id }, select: { status: true } }))?.status ===
      "UNFULFILLED"
  if (!alreadySettled) {
    await notifyStripeAlert(
      "card pay-now: registration deleted before payment settled",
      `PI ${paymentIntent ?? "?"} (session ${session.id}): a pay-now payment settled but its registration had been deleted. Nothing to mark PAID. Money retained; refund or resolve manually.`,
    )
  }
  return { status: 200 }
}

// Capacity gone / event deleted after the customer paid: keep the money
// (no-refund policy) and signal ops. No publicToken written.
async function terminalizeAfterPersistFailure(
  session: import("stripe").Stripe.Checkout.Session,
  staging: { id: number },
  result: { status: number; error: string },
  paymentIntent: string | null,
): Promise<{ status: number }> {
  console.error(
    `Stripe webhook: registration could not be created after payment for PI ${paymentIntent ?? "?"} (${result.error}); money retained, manual review needed`,
  )
  await notifyStripeAlert(
    "registration not created after payment — money retained",
    `PI ${paymentIntent ?? "?"} (session ${session.id}): ${result.error}. Customer charged, no seat delivered.`,
  )
  // Terminal: capacity gone / event deleted after payment. Mark the row
  // UNFULFILLED so the success page can tell the customer, rather than
  // stranding them on "being finalised". Payload retained for ops.
  await prisma.checkoutSession.update({ where: { id: staging.id }, data: { status: "UNFULFILLED" } })
  return { status: 200 }
}

// `duplicate:true` covers TWO different situations that must not be
// treated the same:
//  1. A genuine double-charge: two different Checkout Sessions
//     (different PaymentIntents) for the same event+email both complete
//     inside persistRegistration's dedupe window. A real second charge —
//     alert-worthy.
//  2. An expected SAME-session redelivery: the publicToken `update` below
//     threw on a PRIOR pass after persistRegistration already succeeded,
//     the outer catch unclaimed the row, and Stripe redelivered the
//     identical event. persistRegistration finds its own registration and
//     reports `duplicate: true`, but only one charge ever happened —
//     alerting here would be a false "second charge" signal every time.
// Distinguish them by comparing this event's PaymentIntent against the
// one stored on the existing registration; only alert when they differ.
async function finalizeDuplicateOrToken(
  result: { ref: string; duplicate?: boolean },
  paymentIntent: string | null,
  session: import("stripe").Stripe.Checkout.Session,
  staging: { id: number },
): Promise<void> {
  let sameChargeRedelivered = false
  if (result.duplicate) {
    const existingReg = await prisma.registration.findUnique({
      where: { publicToken: result.ref },
      select: { id: true, paymentRef: true },
    })
    sameChargeRedelivered = !!paymentIntent && existingReg?.paymentRef === paymentIntent
    if (!sameChargeRedelivered) {
      console.error(
        `Stripe webhook: duplicate registration after payment for PI ${paymentIntent ?? "?"}; second charge retained, manual review needed`,
      )
      await notifyStripeAlert(
        "duplicate charge — second payment retained",
        `PI ${paymentIntent ?? "?"} (session ${session.id}): a second charge landed for an existing registration (id ${existingReg?.id ?? "?"}). No new seat; money retained.`,
      )
    }
  }
  // A genuine duplicate (different payer/charge) must never write the
  // EXISTING registration's publicToken onto THIS payer's CheckoutSession
  // — that ref resolves on the success page (incl. the check-in QR),
  // so doing so would leak another payer's PII/credential to this one.
  // Only a same-session redelivery (one charge, one owner) may write it.
  if (!result.duplicate || sameChargeRedelivered) {
    await prisma.checkoutSession.update({
      where: { id: staging.id },
      data: { publicToken: result.ref },
    })
  } else {
    // Genuine duplicate charge: the existing registration's token is
    // withheld from this second payer. Terminalize the row as UNFULFILLED so
    // the success page shows the contact-us state, not "being finalised"
    // forever, and so a later redelivery isn't mistaken for the crash-
    // recovery case below (a COMPLETED row with no token → a persist that died
    // before the token write). Ops was already alerted above.
    await prisma.checkoutSession.update({
      where: { id: staging.id },
      data: { status: "UNFULFILLED" },
    })
  }
}

/**
 * Claims the staged CheckoutSession (atomic OPEN→COMPLETED) and persists the
 * real Registration as PAID. The ONLY place a paid Registration is created —
 * never trust a success-page redirect. Contains NO refund calls (see the policy
 * note on handleStripeWebhook): on any "charged but undelivered" outcome it
 * keeps the money and emits an ops signal.
 * @param session the paid Stripe Checkout Session
 * @returns the webhook result
 */
async function completePaidCheckout(
  session: import("stripe").Stripe.Checkout.Session,
): Promise<{ status: number }> {
  const staging = await prisma.checkoutSession.findUnique({ where: { stripeSessionId: session.id } })
  if (!staging) {
    // A paid session with NO staging row means the row was cascade-deleted out
    // from under an in-flight checkout — e.g. deleteEvent wiped the event (and
    // its CheckoutSessions) while the customer was on the Stripe page.
    // Money is retained (no-refund policy) and the CRM has zero record of it.
    // Every other charged-but-undelivered branch alerts ops; this one must too
    // rather than a silent 200. Payment Link sessions are filtered out
    // upstream in handleStripeWebhook, so any other unstaged paid session is a
    // real lost registration.
    console.error(
      `Stripe webhook: paid session ${session.id} has no staging row (cascade-deleted mid-checkout?); money retained, no registration exists, manual review needed`,
    )
    await notifyStripeAlert(
      "charged but no staging row — session vanished",
      `Session ${session.id}: payment settled but the staged CheckoutSession no longer exists (event likely deleted mid-checkout). No registration created. Money retained; resolve manually.`,
    )
    return { status: 200 }
  }
  // Fundraiser card payment: its own claim/record path. Checked before the
  // non-OPEN handling (which is ticket-specific). The session metadata catches
  // a row whose fundraiserEntryId was nulled by an entry delete.
  if (staging.fundraiserEntryId != null || session.metadata?.fundraiserEntryId) {
    return completeFundraiserPayment(session, staging)
  }
  // Bounded like the reversal deferral (checkoutInFlight): past the grace window a refund may already be acked.
  const lateClaim = isLateClaimable(staging) && isWithinPayloadGrace(staging)
  // Pay-now row (existing Registration, empty payload) whose session lapsed
  // before a late or retried paid confirmation arrived. It needs no payload,
  // so it can still mark its registration PAID.
  const payNowLate = isPayNowLateClaimable(staging)
  if (staging.status !== "OPEN" && !lateClaim && !payNowLate) return handleNonOpenStaging(session, staging)

  // AUD-4-23: an OPEN row with an empty payload and no registration is a
  // pay-now checkout whose registration was deleted (FK is SetNull). It can
  // never be built from a payload, so settle it instead of throwing and
  // being retried by Stripe for days.
  if (staging.status === "OPEN" && !staging.payload && staging.registrationId == null) {
    return terminalizeDeletedPayNowRegistration(session, staging)
  }

  // Atomically claim the row: flip OPEN→COMPLETED (or a late EXPIRED→COMPLETED,
  // see isLateClaimable) in a single conditional UPDATE before any side effect.
  // Stripe retries delivery, so two near-simultaneous redeliveries can both
  // pass the findUnique above; only the one whose updateMany matches
  // (count===1) owns the transition and proceeds — the loser no-ops. Prevents
  // double registration (TOCTOU). The late claim also requires the payload to
  // still be there, so a concurrent sweep scrub makes it lose.
  const claim = await prisma.checkoutSession.updateMany({
    where: payNowLate
      ? { id: staging.id, ...payNowLateClaimableWhere() }
      : lateClaim
        ? { id: staging.id, ...ticketDeferralWhere() }
        : { id: staging.id, status: "OPEN" },
    data: { status: "COMPLETED", completedAt: new Date() },
  })
  if (claim.count === 0) {
    // Lost the claim. Re-read: another delivery may have won (idempotent),
    // but the row may also have changed under our stale read (sweep scrubbed
    // it, or an unpaid delivery reopened it) — never ack a paid session that
    // has no registration without a retry or an ops signal.
    const current = await prisma.checkoutSession.findUnique({ where: { id: staging.id } })
    // #1227: a young COMPLETED row without a token means the winner may still
    // fail and reopen it; ack only once it has finished (token) or aged out.
    if (current && isClaimInFlight(current)) return { status: 500 }
    if (current && (current.status === "COMPLETED" || current.status === "UNFULFILLED")) return { status: 200 }
    if (current && (current.status === "OPEN" || (isLateClaimable(current) && isWithinPayloadGrace(current)) || isPayNowLateClaimable(current))) return { status: 500 } // claimable again → Stripe redelivers
    const payNow = staging.registrationId != null
    const state = current ? (payNow ? current.status : `${current.status} with its payload gone`) : "gone (deleted mid-claim)"
    await notifyStripeAlert(
      "charged but checkout no longer claimable",
      payNow
        ? `Session ${session.id}: pay-now payment settled but the staged CheckoutSession is ${state}. Registration ${staging.registrationId} was NOT marked PAID. Money retained; mark it paid manually.`
        : `Session ${session.id}: payment settled but the staged CheckoutSession is ${state}. No registration created. Money retained; resolve manually.`,
    )
    return { status: 200 }
  }

  // Everything below the claim can throw for reasons that are NOT a deliberate
  // "charged but undelivered" outcome (decrypt failure, a transient DB error
  // inside persistRegistration, etc). Those deliberate outcomes each `return`
  // their own 200 below and are NOT caught here — only an actual exception is.
  // Without this, the row would already be COMPLETED (see the claim above) so
  // a Stripe retry would hit the `staging.status !== "OPEN"` guard at the top
  // of this function and silently no-op — money taken, registration lost for
  // good. On catch we unclaim back to OPEN so a redelivery can retry,
  // and return 500 so Stripe actually redelivers.
  try {
    // Existing-registration pay-now (Task): the staging row references an already
    // -created Registration — mark THAT row PAID instead of persisting a new one.
    if (staging.registrationId != null) {
      return await completeExistingRegistrationPayment(session, staging)
    }

    const priced = JSON.parse(decrypt(staging.payload)) as PricedRegistration
    // Re-fetch the event with the SAME capacity-filter shape as the public
    // register endpoint (fetchEventWithTickets in eventRegistration.ts) — by id
    // here since the staging row only carries eventId, not slug. Both fetches
    // import EVENT_CAPACITY_INCLUDE from the shared leaf module so they can
    // never silently drift apart.
    const fullEvent = await prisma.event.findUnique({
      where: { id: staging.eventId },
      include: EVENT_CAPACITY_INCLUDE,
    })

    const paymentIntent = piOf(session.payment_intent)

    const mismatch = await rejectOnAmountMismatch(session, staging, priced, paymentIntent)
    if (mismatch) return mismatch

    // `!fullEvent` (the event was deleted between checkout and webhook) is treated
    // exactly like a persist failure: money already taken, row stays COMPLETED,
    // ops signalled. Returning without completing would leave the staging row
    // stuck OPEN forever (Stripe got its 200 and won't retry).
    const result = fullEvent
      ? await persistRegistration(fullEvent as unknown as EventWithTickets, priced, {
          paymentStatus: "PAID",
          paymentRef: paymentIntent ?? undefined,
        })
      : { ok: false as const, status: 500, error: "Event no longer exists" }

    if (!result.ok) return await terminalizeAfterPersistFailure(session, staging, result, paymentIntent)

    await finalizeDuplicateOrToken(result, paymentIntent, session, staging)
    return { status: 200 }
  } catch (err) {
    console.error(
      `Stripe webhook: unexpected error persisting registration for session ${session.id}; unclaiming so Stripe can retry`,
      err,
    )
    // Email ops too — matching every sibling terminal branch. On a
    // persistent cause (corrupt/undecryptable payload, repeatable DB error) the
    // unclaim+500 loop below just retries silently for Stripe's ~3-day window;
    // without this alert, ops relying on the email channel never learns a
    // customer was charged with no registration until the sweep expires the row.
    await notifyStripeAlert(
      "persist failed after payment — money retained, Stripe retrying",
      `Session ${session.id}: payment settled but persisting the registration threw (${err instanceof Error ? err.message : String(err)}). Row unclaimed for Stripe retry; if retries exhaust, the customer was charged with no seat. Resolve manually.`,
    )
    await prisma.checkoutSession.updateMany({
      where: { id: staging.id, status: "COMPLETED" },
      // Reset expiresAt too: an unclaim landing near the end of the
      // 31-min checkout window would otherwise leave too little runway for
      // Stripe's retry to land before the hourly sweep expires the row.
      // A late pay-now claim goes back to EXPIRED (still claimable, no payload
      // to protect) so the sweep never has to re-handle it.
      data: payNowLate
        ? { status: "EXPIRED", completedAt: null }
        : { status: "OPEN", completedAt: null, expiresAt: new Date(Date.now() + CHECKOUT_EXPIRY_MS), expiredAt: null },
    })
    return { status: 500 }
  }
}

// Existing-registration pay-now: the staged CheckoutSession references a
// Registration that already exists (created earlier as a PENDING bank-transfer
// booking). Mark it PAID. Never persists a new registration. No refunds: an
// amount mismatch or an already-settled row keeps the money and alerts ops.
async function completeExistingRegistrationPayment(
  session: import("stripe").Stripe.Checkout.Session,
  staging: { id: number; registrationId: number | null; surchargeCents: number },
): Promise<{ status: number }> {
  const reg = await prisma.registration.findUnique({
    where: { id: staging.registrationId! },
    // paymentRef distinguishes a benign same-session redelivery from a genuine
    // second charge in the already-settled branch below ( parity).
    select: { id: true, publicToken: true, totalAmount: true, paymentRef: true, paymentStatus: true },
  })
  const paymentIntent = piOf(session.payment_intent)
  if (!reg) {
    // Registration vanished (e.g. DRAFT reset) after checkout started; SetNull
    // would also have nulled registrationId, so this is the belt-and-braces case.
    console.error(
      `Stripe webhook: paid pay-now session ${session.id} has no registration (id ${staging.registrationId}); money retained, manual review needed`,
    )
    await notifyStripeAlert(
      "card pay-now: registration missing after payment",
      `Session ${session.id}: settled but the target registration no longer exists. Money retained; resolve manually.`,
    )
    return { status: 200 }
  }

  // A CANCELLED registration is not payable: the flip below would match
  // nothing and the "already settled" alert would mislead ops. Keep the money
  // (no-refund policy), record the checkout as UNFULFILLED, alert accurately,
  // and do not write the registration's publicToken onto the checkout row.
  if (reg.paymentStatus === "CANCELLED") {
    console.error(
      `Stripe webhook: pay-now settled for CANCELLED registration ${reg.id} (session ${session.id}); money retained, manual review needed`,
    )
    await notifyStripeAlert(
      "card pay-now: registration cancelled — payment retained",
      `Session ${session.id}: pay-now payment settled but registration ${reg.id} is CANCELLED. Not marked paid. Money retained; refund or reinstate manually.`,
    )
    await prisma.checkoutSession.update({ where: { id: staging.id }, data: { status: "UNFULFILLED" } })
    return { status: 200 }
  }

  const expectedCents = toCents(reg.totalAmount) + staging.surchargeCents
  if (!sessionChargeMatches(session, expectedCents)) {
    console.error(
      `Stripe webhook: pay-now amount mismatch (charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)}) for PI ${paymentIntent ?? "?"}; registration ${reg.id} left unpaid, money retained`,
    )
    await notifyStripeAlert(
      "card pay-now: amount mismatch — money retained",
      `Charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)} for registration ${reg.id} (session ${session.id}). Not marked paid.`,
    )
    await prisma.checkoutSession.update({ where: { id: staging.id }, data: { status: "UNFULFILLED" } })
    return { status: 200 }
  }

  // Idempotent flip: only a still-PENDING row transitions.
  let upd: { count: number }
  try {
    upd = await prisma.registration.updateMany({
      where: { id: reg.id, paymentStatus: "PENDING" },
      data: { paymentStatus: "PAID", paymentRef: paymentIntent ?? undefined },
    })
  } catch (e) {
    if (!isP2002(e)) throw e
    // paymentRef is unique (AUD-6-11): this PaymentIntent is already linked to another booking. Keep the
    // money (no-refund policy), leave this booking unpaid and ask ops to resolve it by hand.
    console.error(`Stripe webhook: PI ${paymentIntent ?? "?"} already linked to another registration; registration ${reg.id} left unpaid, money retained`)
    await notifyStripeAlert(
      "card pay-now: payment already linked to another booking — money retained",
      `Registration ${reg.id} (session ${session.id}): the PaymentIntent is already on a different booking. Not marked paid; resolve manually.`,
    )
    await prisma.checkoutSession.update({ where: { id: staging.id }, data: { status: "UNFULFILLED" } })
    return { status: 200 }
  }
  if (upd.count === 0) {
    // count===0: the flip didn't apply because the row is no longer PENDING. Two
    // cases, distinguished by comparing the stored paymentRef to this delivery's
    // PaymentIntent (mirrors the legacy completion path):
    //  - SAME PaymentIntent already on the row → a benign same-session redelivery
    //    (a prior pass marked PAID then died before the token write below). Just
    //    backfill the token; do NOT alert — the legacy path's false-alert bug.
    //  - DIFFERENT PaymentIntent (or a bank-reconciled PAID with no paymentRef) →
    //    a genuine second charge on an already-settled registration. Keep the
    //    money (no-refund policy) and alert ops.
    const sameChargeRedelivered = !!paymentIntent && reg.paymentRef === paymentIntent
    if (!sameChargeRedelivered) {
      console.error(
        `Stripe webhook: pay-now for registration ${reg.id} that was already settled; second payment retained, manual review needed`,
      )
      await notifyStripeAlert(
        "card pay-now: registration already settled — payment retained",
        `Registration ${reg.id} (session ${session.id}) was already paid when a card pay-now settled. No double credit; money retained.`,
      )
    }
  }

  // Resolve the success page (?token=cs_...) to the now-PAID registration, even
  // in the already-settled case — the payer should see the paid state, not
  // "being finalised".
  await prisma.checkoutSession.update({ where: { id: staging.id }, data: { publicToken: reg.publicToken } })
  return { status: 200 }
}

/**
 * True when a FUNDRAISER_PAYMENT_REFUNDED audit row exists for this PaymentIntent,
 * i.e. the payment was already removed by an earlier full refund.
 * @param pi Stripe PaymentIntent id
 */
async function alreadyRefunded(pi: string): Promise<boolean> {
  const row = await prisma.auditLog.findFirst({
    where: { action: "FUNDRAISER_PAYMENT_REFUNDED", metadata: { path: ["stripePaymentRef"], equals: pi } },
    select: { id: true },
  })
  return row != null
}

/**
 * Close a fully refunded fundraiser checkout that expired before it was recorded:
 * flip its staging row EXPIRED→UNFULFILLED so `completeFundraiserPayment` treats a
 * late `checkout.session.completed` as already handled and inserts no payment.
 * Conditional on EXPIRED, so it never touches a row a completion already claimed.
 * @param stripeSessionId Stripe Checkout Session id of the staging row
 * @returns true when this call closed the row, false when it was no longer EXPIRED
 */
async function closeRefundedExpiredFundraiserRow(stripeSessionId: string): Promise<boolean> {
  const r = await prisma.checkoutSession.updateMany({
    where: { stripeSessionId, status: "EXPIRED" },
    data: { status: "UNFULFILLED", completedAt: new Date() },
  })
  return r.count > 0
}

// Normalises a Stripe expandable reference (string id or expanded object) to a
// plain id string, or null when absent.
function piOf(pi: string | { id: string } | null | undefined): string | null {
  if (!pi) return null
  return typeof pi === "string" ? pi : pi.id
}

// Reacts to a Stripe-side reversal (full refund or chargeback): resolves the
// Registration by its plaintext paymentRef (the PaymentIntent id) and frees the
// seat by flipping it CANCELLED. Audited with a null actor (AUD-4-25: AuditLog.userId
// is nullable, null reads as "System"); the console.error stays as the ops signal.
// Never issues a refund.
async function cancelRegistrationByPaymentIntent(pi: string | null, reason: string): Promise<{ status: number }> {
  if (!pi) return { status: 200 }
  const findReg = () =>
    prisma.registration.findFirst({
      where: { paymentRef: pi },
      select: { id: true, eventId: true, paymentStatus: true },
    })
  let reg = await findReg()
  if (!reg) {
    const inFlight = await checkoutInFlight(pi, reason)
    if (inFlight === "busy") {
      console.error(`Stripe webhook: ${reason} for PI ${pi} could not be applied (repeated write conflicts); deferring for Stripe redelivery`)
      return { status: 500 }
    }
    if (inFlight) {
      console.error(`Stripe webhook: ${reason} for PI ${pi} arrived before its checkout completed; deferring for Stripe redelivery`)
      return { status: 500 }
    }
    // Completion may have landed while we resolved the session — look again
    // before acknowledging, or its registration would stay active.
    reg = await findReg()
    if (!reg) return { status: 200 }
  }
  if (reg.paymentStatus === "CANCELLED") return { status: 200 } // already cancelled → no-op
  // One transaction: the seat is never freed without its audit row (AUD-4-25).
  await prisma.$transaction(async (tx) => {
    await tx.registration.update({ where: { id: reg.id }, data: { paymentStatus: "CANCELLED" } })
    await logAuditTx(tx, null, "REGISTRATION_CANCELLED_STRIPE", "Registration", reg.id, { eventId: reg.eventId, reason })
  })
  console.error(`Stripe webhook: registration ${reg.id} (event ${reg.eventId}) auto-cancelled by ${reason}`)
  return { status: 200 }
}

// No registration carries this PaymentIntent yet. Stripe doesn't order
// deliveries, so the reversal may have beaten checkout.session.completed —
// acknowledging it now would let that later completion activate a refunded or
// disputed booking. Resolve the PI to its Checkout Session: while
// the staging row is still in flight (OPEN, or COMPLETED but not yet holding
// its registration's token) return 500 so Stripe redelivers the reversal after
// completion lands. Any other state means no registration will ever carry this
// PI (unknown PI, expired, unfulfilled, or a second charge on an already-settled
// booking) — the caller re-checks paymentRef once, then acknowledges.
// A fundraiser card payment never gets a registration or a publicToken, so its
// COMPLETED row is settled, not in flight: a full refund removes the recorded ONLINE
// payment (reverseFundraiserPayment) and alerts ops; a dispute only alerts. The
// caller then acknowledges. A replayed full refund (or a later dispute on an
// already refunded charge) finds the payment row gone but a
// FUNDRAISER_PAYMENT_REFUNDED audit row for the PI: logged and acknowledged
// without alerting ops. An EXPIRED fundraiser row has no payment yet but is
// still claimable by a late completion (fundraiserWebhook CLAIMABLE), so a full
// refund closes it EXPIRED→UNFULFILLED first: the late completion then finds a
// terminal row and records nothing. If that completion claimed the row in the
// meantime, return true (500) so the redelivered refund reverses its payment.
/**
 * Decide whether a reversal must wait for Stripe redelivery. A tokenless COMPLETED
 * row with null completedAt counts as stale (settled), like the success page (#1109).
 * @param pi Stripe PaymentIntent id
 * @param reason "refund" or "dispute"
 * @returns true when the checkout is still in flight, "busy" when the fundraiser
 * reversal hit repeated write conflicts (retry), false when the caller may acknowledge
 */
async function checkoutInFlight(pi: string, reason: string): Promise<boolean | "busy"> {
  const { data } = await getStripe().checkout.sessions.list({ payment_intent: pi, limit: 1 })
  if (!data[0]) return false
  const staging = await prisma.checkoutSession.findUnique({
    where: { stripeSessionId: data[0].id },
    select: { status: true, publicToken: true, fundraiserEntryId: true, completedAt: true },
  })
  if (staging?.fundraiserEntryId != null || data[0].metadata?.fundraiserEntryId) {
    if (staging?.status === "OPEN") return true
    const entryRef = staging?.fundraiserEntryId ?? data[0].metadata?.fundraiserEntryId ?? "unknown"
    const head = `PI ${pi} (session ${data[0].id}, fundraiser entry ${entryRef}): a refund or dispute was received for a fundraiser card payment. `
    // Only a COMPLETED staging row can have a recorded FundraiserPayment; any
    // other state (UNFULFILLED, EXPIRED, no row) has not counted as paid. An
    // EXPIRED row could still be claimed later, so a refund closes it below.
    // Even when COMPLETED, look the row up before giving row-specific instructions.
    const recorded = staging?.status === "COMPLETED"
      ? await prisma.fundraiserPayment.findUnique({ where: { stripePaymentRef: pi }, select: { id: true, entryId: true } })
      : null
    if (recorded && reason === "refund") {
      // Full refund (partials never reach here): Stripe is authoritative, so take the payment off the order.
      const rev = await reverseFundraiserPayment(pi, "refund")
      if (rev.kind === "busy") return "busy" // 500 so Stripe redelivers
      console.error(`Stripe webhook: full refund on fundraiser card payment PI ${pi}; payment ${recorded.id} removed from entry ${recorded.entryId}`)
      if (rev.kind === "reversed") {
        await notifyStripeAlert(
          "fundraiser card payment refunded",
          head +
            `The payment was removed from the fundraiser order; the buyer now shows as owing. ` +
            `Check the entry's balance and tell the treasurer if totals were already handed over.`,
        )
      }
    } else if (recorded) {
      console.error(`Stripe webhook: dispute on fundraiser card payment PI ${pi}; payment left in place`)
      await notifyStripeAlert(
        "fundraiser card payment disputed",
        head +
          `The payment is unchanged in the app until Stripe closes the dispute. ` +
          `If it is lost, reconcile fundraiser entry ${recorded.entryId} outside the app (FundraiserPayment ${recorded.id}, stripePaymentRef = ${pi}): see "Reconciling a partial refund or a lost dispute" in the fundraiser docs.`,
      )
    } else if (staging?.status === "COMPLETED" && (await alreadyRefunded(pi))) {
      console.error(`Stripe webhook: refund/dispute on fundraiser card payment PI ${pi}; already refunded and removed earlier, nothing to do`)
    } else if (staging?.status === "COMPLETED") {
      console.error(`Stripe webhook: refund/dispute on fundraiser card payment PI ${pi}; checkout COMPLETED but no payment row found`)
      await notifyStripeAlert(
        "fundraiser card payment refunded or disputed",
        head +
          `The checkout is marked completed, but no FundraiserPayment row with stripePaymentRef = ${pi} was found. ` +
          `Check the fundraiser ledger for entry ${entryRef} for a manually recorded (cash/bank) payment for this charge. ` +
          `If one exists, delete it in the app from the event's fundraiser page (deleting a manual payment is audited). ` +
          `Check in Stripe that the money was returned to the payer.`,
      )
    } else if (staging?.status === "EXPIRED" && reason === "refund") {
      const closed = await closeRefundedExpiredFundraiserRow(data[0].id)
      if (!closed) return true // a late completion claimed it meanwhile: redeliver, then reverse it
      console.error(`Stripe webhook: full refund on unrecorded fundraiser card payment PI ${pi} (EXPIRED); row closed UNFULFILLED so a late completion cannot record it`)
      await notifyStripeAlert(
        "fundraiser card payment refunded",
        head +
          `The checkout expired before it was recorded in the app, so no FundraiserPayment row exists for this charge ` +
          `and the fundraiser ledger needs no correction. The checkout is now closed, so a late completion for it will not record a payment. ` +
          `Check in Stripe that the money was returned to the payer.`,
      )
    } else {
      const state = staging?.status ?? "no staging row"
      console.error(`Stripe webhook: refund/dispute on unrecorded fundraiser card payment PI ${pi} (${state}); no ledger change needed`)
      await notifyStripeAlert(
        "fundraiser card payment refunded or disputed",
        head +
          `The checkout was not recorded in the app (staging status: ${state}), so no FundraiserPayment row was recorded for this charge ` +
          `and the fundraiser ledger needs no correction. Check in Stripe that the money was returned to the payer.`,
      )
    }
    return false
  }
  // An EXPIRED row that can still be claimed by a late completion (payload
  // held, or a pay-now row) is in flight too, but only inside the 72h grace window (#3369).
  // COMPLETED with no token is mid-persist only briefly. Past REVERSAL_SETTLE_MS the success page treats it as
  // settled too, so a reversal stops 500ing on every Stripe retry for a row that never got its registration (AUD-4-24).
  // A null completedAt (legacy row; the only COMPLETED writer sets it) is stale too and not reopenable (#1109).
  let midPersist = staging?.status === "COMPLETED" && !staging.publicToken &&
    !!staging.completedAt && Date.now() - staging.completedAt.getTime() < REVERSAL_SETTLE_MS
  if (staging?.status === "COMPLETED" && !staging.publicToken && !midPersist && staging.completedAt) {
    // Old, but a stranded claim (payload held, no registration) is reopened by the next completion
    // retry (AUD-4-17). Acking the reversal now would let that retry book a refunded payment, so keep deferring.
    midPersist = (await prisma.checkoutSession.count({
      where: { stripeSessionId: data[0].id, status: "COMPLETED", publicToken: null, registrationId: null, payload: { not: "" } },
    })) > 0
  }
  if (staging?.status === "OPEN" || midPersist) return true
  if (staging?.status !== "EXPIRED") return false
  // Count with the shared filter instead of selecting the encrypted payload.
  return (
    (await prisma.checkoutSession.count({
      where: {
        stripeSessionId: data[0].id,
        // Both branches are bounded to the 72h grace so a completion that never
        // arrives cannot 500 the reversal until the scrub (#3369).
        OR: [ticketDeferralWhere(), payNowLateClaimableWhere()],
      },
    })) > 0
  )
}
