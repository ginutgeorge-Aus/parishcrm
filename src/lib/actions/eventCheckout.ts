"use server"
import { headers } from "next/headers"
import { stripeConfigured } from "@/lib/stripe"
import { fetchEventWithTickets, validateAndPriceRegistration } from "@/lib/eventRegistrationPricing"
import { createEventCheckoutSession, createExistingRegistrationCheckoutSession, leftNoPayableSession, RegistrationNotPayableError } from "@/lib/stripeCheckout"
import { CurrencyPrecisionError } from "@/lib/stripeAmount"
import { rateLimit } from "@/lib/rateLimit"
import { isRegistrationClosed } from "@/lib/eventClose"
import { prisma } from "@/lib/prisma"
import { spendFormNonce, releaseFormNonce, purgeExpiredFormNonces } from "@/lib/formNonce"
import { FORM_ALREADY_SUBMITTED_PAYMENT_MESSAGE } from "@/lib/formNonceMessages"
import { toCents } from "@/lib/formatting"
import { featureGuard } from "@/lib/featureFlags"
import { rateKeyFromHeaders, resolveClientIp } from "@/lib/clientIp"
import { entryTotals } from "@/lib/fundraiserMath"
import { trustedBaseUrl } from "@/lib/trustedBaseUrl"
import { isPublicToken } from "@/lib/publicToken"
import { REGISTRATION_LINK_EXPIRED_MESSAGE, isSlugArg, registrationLinkWhere } from "@/lib/registrationLink"


/**
 * Public entry point for the optional Stripe event-payments flow: prices the
 * registration server-side (never trusting client-sent amounts), then stages
 * a CheckoutSession row and starts a Stripe Checkout Session. Mirrors the
 * unauth `POST /api/events/[slug]/register` route's guards (rate limit, IP
 * trust, publish/past-event checks) since this is equally a public callable
 * endpoint despite being a server action rather than a route handler.
 */
export async function startEventCheckout(
  slug: string,
  rawBody: unknown,
): Promise<{ ok: true; url: string } | { ok: false; status: number; error: string }> {
  if (!stripeConfigured()) {
    return { ok: false, status: 400, error: "Online payment unavailable" }
  }

  const h = await headers()
  // Resolved once, same rule as the register route: `key` (IPv4 or IPv6 /64) feeds the limiter, `ip` is the validated address.
  const { ip, key } = resolveClientIp(h)
  if (!await rateLimit(`checkout:${key}`, 10, 60_000)) {
    return { ok: false, status: 429, error: "Too many attempts" }
  }
  // After the throttle; public caller gets the unpublished-event 404, not the admin wording.
  if (await featureGuard("events")) return { ok: false, status: 404, error: "Event not found" }
  // Runtime type is caller-controlled: an object here would reach Prisma as a filter.
  if (!isSlugArg(slug)) return { ok: false, status: 404, error: "Event not found" }

  // Shared with createEventRegistration so both flows agree on ticket/capacity
  // data and the include shape can't silently drift between them.
  const event = await fetchEventWithTickets(slug)

  // Unpublished must be indistinguishable from not-found.
  if (!event?.isPublished) {
    return { ok: false, status: 404, error: "Event not found" }
  }

  // Past events stop accepting registrations/payments — same rule as
  // createEventRegistration.
  const closesAt = event.endDate ?? event.date
  if (closesAt && closesAt < new Date()) {
    return { ok: false, status: 404, error: "Event not found" }
  }

  // Registration explicitly closed (manual flag or deadline passed) — the
  // bank-transfer/free path (createEventRegistration) gates on this before
  // pricing; the card path must too, or a closed event stays payable by card
  // while the free form 400s. Same 400/message as that path.
  if (isRegistrationClosed(event)) {
    return { ok: false, status: 400, error: "Registration for this event is closed." }
  }

  if (!event.onlinePaymentEnabled) {
    return { ok: false, status: 400, error: "Online payment not enabled for this event" }
  }

  const v = await validateAndPriceRegistration(event, rawBody, ip)
  if (!v.ok) return v

  if (v.priced.totalAmount <= 0) {
    return { ok: false, status: 400, error: "This event is free — register without payment" }
  }

  // Stripe return URLs: trusted config only (see trustedReturnOrigin).
  const origin = trustedReturnOrigin(trustedBaseUrl(), h.get("origin"))
  if (!origin) {
    return { ok: false, status: 500, error: "Payment configuration error" }
  }
  // Single-use form nonce (#3312): spend it here, at session creation, so one
  // rendered form cannot open many payable sessions. It is stripped from the
  // staged payload so the paid-webhook persist does not try to spend it again
  // (a second paid session would otherwise lose its registration).
  const { formNonce, ...priced } = v.priced
  if (formNonce && !(await spendFormNonce(prisma, formNonce))) {
    return { ok: false, status: 400, error: FORM_ALREADY_SUBMITTED_PAYMENT_MESSAGE }
  }
  // The paid webhook persist never sees the nonce, so paid-only deployments need this purge. Safe
  // against replay: a row's expiresAt is spend time + token max age + a 1h margin, so it outlives
  // every token carrying its nonce, including a request already past validation (best-effort, not awaited).
  if (formNonce) purgeExpiredFormNonces()
  try {
    const res = await withCurrencyGuard(() => createEventCheckoutSession(event, priced, origin))
    // Not-available / currency rejection: no Stripe session was created, so the retry must work.
    if (!res.ok && formNonce) await releaseFormNonce(formNonce)
    return res
  } catch (e) {
    // Only a Stripe rejection (nothing created) or a session confirmed expired frees the nonce. A
    // network/unknown error may have created a session, so keep it spent: releasing could allow a
    // second payable session.
    if (formNonce && (isStripeRejection(e) || leftNoPayableSession(e))) await releaseFormNonce(formNonce)
    throw e
  }
}

/**
 * Whether a Stripe error means the request was refused outright, so no session exists
 * and the form nonce can be released.
 * @param e the caught error
 * @returns true for invalid-request, authentication, permission and rate-limit (429) errors
 */
function isStripeRejection(e: unknown): boolean {
  const type = (e as { type?: unknown } | null)?.type
  return type === "StripeInvalidRequestError" || type === "StripeAuthenticationError" || type === "StripePermissionError" || type === "StripeRateLimitError"
}

/**
 * Pay-now-by-card for an EXISTING pending registration, reached from the
 * payment-reminder success page. Public callable (like startEventCheckout), so
 * it re-guards access itself: Stripe configured, rate-limited, event published +
 * online-payment enabled, and the registration must be event-scoped + PENDING +
 * non-free. No past-event / registration-closed gate: a registered attendee owes
 * the money regardless of the event date.
 */
export async function startExistingRegistrationCheckout(
  slug: string,
  publicToken: string,
): Promise<{ ok: true; url: string } | { ok: false; status: number; error: string }> {
  if (!stripeConfigured()) {
    return { ok: false, status: 400, error: "Online payment unavailable" }
  }

  // Runtime types are caller-controlled: reject non-strings and malformed tokens before the throttle
  // and before any DB read, so junk input costs no rate-limit bucket and no query.
  if (!isSlugArg(slug)) return { ok: false, status: 404, error: "Event not found" }
  if (!isPublicToken("registration", publicToken)) {
    return { ok: false, status: 404, error: REGISTRATION_LINK_EXPIRED_MESSAGE }
  }
  const h = await headers()
  const key = rateKeyFromHeaders(h)
  if (!await rateLimit(`checkout:${key}`, 10, 60_000)) {
    return { ok: false, status: 429, error: "Too many attempts" }
  }
  // Public caller gets the unpublished-event 404, not the admin wording.
  if (await featureGuard("events")) return { ok: false, status: 404, error: "Event not found" }

  const event = await prisma.event.findUnique({
    where: { slug },
    select: {
      id: true, slug: true, title: true, isPublished: true,
      onlinePaymentEnabled: true, passCardFee: true,
      ticketTypes: { select: { id: true, name: true } },
    },
  })
  // Unpublished must be indistinguishable from not-found.
  if (!event?.isPublished) {
    return { ok: false, status: 404, error: "Event not found" }
  }
  if (!event.onlinePaymentEnabled) {
    return { ok: false, status: 400, error: "Online payment not enabled for this event" }
  }

  // Event-scoped, opaque-token lookup — never findUnique({id}) (enumeration).
  const registration = await prisma.registration.findFirst({
    where: registrationLinkWhere(publicToken, event.id),
    select: {
      id: true, publicToken: true, paymentStatus: true, totalAmount: true,
      items: { select: { ticketTypeId: true, quantity: true, unitPrice: true } },
    },
  })
  if (!registration) {
    return { ok: false, status: 404, error: REGISTRATION_LINK_EXPIRED_MESSAGE }
  }
  if (registration.paymentStatus !== "PENDING") {
    return { ok: false, status: 400, error: "This registration is not awaiting payment" }
  }
  if (toCents(registration.totalAmount) <= 0) {
    return { ok: false, status: 400, error: "This registration is free — nothing to pay" }
  }

  const origin = trustedReturnOrigin(trustedBaseUrl(), h.get("origin"))
  if (!origin) {
    return { ok: false, status: 500, error: "Payment configuration error" }
  }

  try {
    return await withCurrencyGuard(() => createExistingRegistrationCheckoutSession(event, registration, origin))
  } catch (e) {
    // settled (or prior checkout paid) between the read above and the lock.
    if (e instanceof RegistrationNotPayableError) {
      return { ok: false, status: 400, error: "This registration is not awaiting payment" }
    }
    throw e
  }
}

/**
 * Pay a fundraiser entry's remaining balance by card, from the public
 * /pay/fundraiser/[token] page. Public callable, so it re-guards itself: Stripe
 * configured, rate-limited, events feature on, entry found by its opaque token
 * only, event online payment on, and something still owed. No publish or
 * past-event gate: the token is the only key and the money is owed regardless.
 * @param publicToken the entry's opaque public token
 * @returns the Stripe Checkout URL, or a status + message
 */
export async function startFundraiserCheckout(
  publicToken: string,
): Promise<{ ok: true; url: string } | { ok: false; status: number; error: string }> {
  if (!stripeConfigured()) {
    return { ok: false, status: 400, error: "Online payment unavailable" }
  }
  // Malformed token: refused before the throttle bucket and any DB read.
  if (typeof publicToken !== "string" || !isPublicToken("fundraiser", publicToken)) return { ok: false, status: 404, error: "Not found" }
  const h = await headers()
  const key = rateKeyFromHeaders(h)
  if (!await rateLimit(`fundraiser-checkout:${key}`, 10, 60_000)) {
    return { ok: false, status: 429, error: "Too many attempts" }
  }
  if (await featureGuard("events")) return { ok: false, status: 404, error: "Not found" }

  const entry = await prisma.fundraiserEntry.findUnique({
    where: { publicToken },
    select: {
      id: true, publicToken: true, quantity: true, unitPrice: true,
      payments: { select: { amount: true } },
      fundraiser: { select: { event: { select: { id: true, title: true, passCardFee: true, onlinePaymentEnabled: true } } } },
    },
  })
  if (!entry) return { ok: false, status: 404, error: "Not found" }
  const event = entry.fundraiser.event
  if (!event.onlinePaymentEnabled) {
    return { ok: false, status: 400, error: "Online payment not enabled for this event" }
  }
  const { remainingCents } = entryTotals(entry, entry.payments)
  if (remainingCents <= 0) return { ok: false, status: 400, error: "Nothing left to pay" }

  const origin = trustedReturnOrigin(trustedBaseUrl(), h.get("origin"))
  if (!origin) {
    return { ok: false, status: 500, error: "Payment configuration error" }
  }

  // Loaded lazily: fundraiserCheckout pulls cardFeeSettings (next/cache), which
  // the ticket-checkout action tests' jsdom env can't load.
  const {
    createFundraiserCheckoutSession, FundraiserNotPayableError, FundraiserAmountOutOfRangeError, FundraiserCheckoutBusyError,
  } = await import("@/lib/fundraiserCheckout")
  try {
    return await withCurrencyGuard(() =>
      createFundraiserCheckoutSession({ id: entry.id, publicToken: entry.publicToken, remainingCents }, event, origin),
    )
  } catch (e) {
    if (e instanceof FundraiserNotPayableError) {
      return { ok: false, status: 400, error: "Nothing left to pay, or a card payment is already being processed" }
    }
    if (e instanceof FundraiserAmountOutOfRangeError) {
      return { ok: false, status: 400, error: "This amount can't be paid by card — please contact the organiser" }
    }
    if (e instanceof FundraiserCheckoutBusyError) {
      return { ok: false, status: 503, error: "Payment is busy, try again in a moment" }
    }
    throw e
  }
}

/**
 * Origin (scheme + host + port) for Stripe's return URLs (ticket, existing
 * registration and fundraiser checkouts). Must come from trusted config, never
 * the request: Stripe redirects the payer there after a real charge, so a
 * spoofed header would be an open redirect. The trusted base may carry a path
 * (e.g. AUTH_URL `https://host/api/auth`), so only its origin is kept, matching
 * the reminder email's pay link. The request's Origin header is a dev-only
 * fallback; a missing base in production is a config error (returns "").
 * @param trustedBase configured base URL (AUTH_URL / APP_URL), if any
 * @param headerOrigin the request's Origin header, if any
 * @returns the origin, or "" when none is usable (config error)
 */
function trustedReturnOrigin(trustedBase: string | undefined, headerOrigin: string | null): string {
  if (trustedBase !== undefined) {
    try {
      const { origin } = new URL(trustedBase)
      // Non-http(s) schemes have an opaque origin, serialised as "null".
      return origin === "null" ? "" : origin
    } catch {
      return ""
    }
  }
  return process.env.NODE_ENV === "production" ? "" : headerOrigin ?? ""
}

// A ticket price the configured currency can't charge (fractional amount in a
// zero-decimal currency like JPY) is an event-config error — surface a handled
// message instead of an uncaught 500.
async function withCurrencyGuard(create: () => Promise<{ url: string } | { ok: false; status: 404; error: string }>) {
  try {
    const res = await create()
    if ("ok" in res) return res
    return { ok: true as const, url: res.url }
  } catch (e) {
    if (e instanceof CurrencyPrecisionError) {
      return { ok: false as const, status: 400, error: `This event's price can't be charged in ${e.currency} — please contact the organiser` }
    }
    throw e
  }
}
