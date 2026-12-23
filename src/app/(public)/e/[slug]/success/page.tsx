import type { ReactNode } from "react"
import { prisma } from "@/lib/prisma"
import { hasBankDetails, OFFICE_WILL_SEND_PAYMENT_DETAILS } from "@/lib/eventPaymentRule"
import { isLateClaimable } from "@/lib/checkoutSweep"
import { notFound } from "next/navigation"
import { headers } from "next/headers"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { rateKeyFromHeaders } from "@/lib/clientIp"
import { fmtAUD, toCents, centsToNumber, contactUsSentence } from "@/lib/formatting"
import { buildIcs, googleCalendarUrl } from "@/lib/ics"
import { QrCode } from "@/components/QrCode"
import { getChurchSettings } from "@/lib/churchSettings"
import { computeFamilyWaiver } from "@/lib/eventWaiver"
import { PayNowButton } from "./PayNowButton"
import { stripeConfigured } from "@/lib/stripe"
import { fundraiserSurchargeCents } from "@/lib/fundraiserCheckout"
import { registrationLinkWhere } from "@/lib/registrationLink"
import { isPublicToken } from "@/lib/publicToken"
import type { Organizer } from "@/lib/eventOrganizers"
import type { Metadata } from "next"

// Opaque-token page revealing registrant name + church bank details — never
// index/follow, so a leaked/linked URL can't be search-indexed.
export const metadata: Metadata = { robots: { index: false, follow: false } }

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ ref?: string; token?: string; dup?: string; mail?: string }> }

// The success page is an unauthenticated oracle keyed by an opaque token: a
// valid ?ref= reveals the registrant's name + the church BSB/account.
// Throttle lookups per IP so brute-forcing tokens is not viable, and
// expire the token 30 days after registration so an intercepted/screenshotted
// link is not a permanent key — well past the 7-day payment window.
// Postgres-backed limiter (see dbRateLimit.ts) so the budget survives restarts.
const SUCCESS_LOOKUP_LIMIT = 20
const SUCCESS_LOOKUP_WINDOW_MS = 60_000

function RateLimitedNotice({ churchEmail }: Readonly<{ churchEmail: string }>) {
  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8 text-center">
        <div aria-hidden="true" className="text-4xl mb-4">⏳</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">Too many requests</h1>
        <p className="text-muted-foreground">
          Please wait a moment and reload this page. {contactUsSentence(churchEmail)}
        </p>
      </div>
    </div>
  )
}

/**
 * Per-IP throttle for the success-page token lookup (the ?ref=/?token= paths are an oracle).
 * Only counts a request when a ref or card token is supplied.
 * @param ref registration reference from the query string ("" when absent)
 * @param cardToken card-return token from the query string, or null
 * @param churchEmail contact address shown in the rate-limited notice
 * @returns the rate-limited notice to render, or null when the request may proceed
 */
async function checkSuccessPageRateLimit(
  ref: string,
  cardToken: string | null,
  churchEmail: string,
): Promise<ReactNode | null> {
  if (!ref && !cardToken) return null
  const ip = rateKeyFromHeaders(await headers())
  try {
    if (await dbRateLimit(`success:${ip}`, SUCCESS_LOOKUP_LIMIT, SUCCESS_LOOKUP_WINDOW_MS)) return null
  } catch {
    // Fail open: a limiter DB hiccup must not hide a payer's confirmation page.
    return null
  }
  return <RateLimitedNotice churchEmail={churchEmail} />
}

// Resolve a card (pay-now) return to the registration's own publicToken via
// the CheckoutSession the webhook (Task 5) stamps on payment success. The
// webhook can lag the Stripe redirect by a moment, so a matching session
// with no publicToken yet is "payment received, still finalising" — not a
// 404 — while a token that matches no session at all falls through to the
// ordinary not-found view below.
// How long a claimed (COMPLETED) session may lack its publicToken before the
// success page stops calling it "being finalised". persistRegistration takes
// seconds; beyond this the claim is treated as orphaned.
const COMPLETED_IN_FLIGHT_MS = 10 * 60 * 1000

// A still-pending checkout older than this stops promising an imminent email:
// a card webhook never takes this long, so it is either a slow bank-debit
// settlement (days) or a webhook that never arrives (payload held up to 72h).
const PENDING_DELAYED_MS = 60 * 60 * 1000

/**
 * Resolve a Stripe card-return token to the created registration ref, or to a
 * pending / unfulfilled outcome when the webhook has not produced one.
 * @param cardToken `cs_...` session id from the return URL, or null
 * @param ref already-known registration ref (skips the lookup when set)
 * @param eventId event the page belongs to (the session must match it)
 * @returns the ref plus pending / unfulfilled / delayed flags
 */
async function resolveCardPaymentRef(
  cardToken: string | null,
  ref: string,
  eventId: number,
): Promise<{ resolvedRef: string; paymentPending: boolean; paymentUnfulfilled: boolean; paymentDelayed: boolean }> {
  const noOutcome = { resolvedRef: ref, paymentPending: false, paymentUnfulfilled: false, paymentDelayed: false }
  if (!cardToken || ref) return noOutcome

  const checkoutSession = await prisma.checkoutSession.findUnique({
    where: { stripeSessionId: cardToken },
  })
  // Event-scope the match (style guard) — a session for a different
  // event must not resolve here even though cs_... ids aren't enumerable.
  if (checkoutSession?.eventId !== eventId) return noOutcome

  if (checkoutSession.publicToken) return { ...noOutcome, resolvedRef: checkoutSession.publicToken }

  // Terminal "charged but couldn't register" outcomes where the webhook keeps
  // the money for manual ops and never writes a publicToken — render the
  // contact-us state, not "being finalised" forever:
  //  - UNFULFILLED: capacity gone / event deleted / amount mismatch.
  //  - EXPIRED that can no longer be claimed late (payload scrubbed, or a
  //    pay-now row): a late webhook (e.g. BECS async payment) still
  //    confirmed the charge. An EXPIRED row that still holds its payload is
  //    in flight: a late Stripe confirmation can still create the booking.
  //    Genuine duplicate charges are also terminalized UNFULFILLED.
  //  - COMPLETED with no token past COMPLETED_IN_FLIGHT_MS: the process died
  //    after the claim but before creating the registration; redelivery only
  //    alerts ops, so the token never arrives.
  // Anything else is in flight → pending: OPEN is pre-webhook lag, and a
  // fresh COMPLETED with no token means the webhook is mid-persist (or
  // crashed before the token write, which a Stripe redelivery backfills).
  const completedStale =
    checkoutSession.status === "COMPLETED" &&
    (!checkoutSession.completedAt || Date.now() - checkoutSession.completedAt.getTime() > COMPLETED_IN_FLIGHT_MS)
  const isUnfulfilled =
    checkoutSession.status === "UNFULFILLED" ||
    (checkoutSession.status === "EXPIRED" && !isLateClaimable(checkoutSession)) ||
    completedStale
  // A fresh COMPLETED row is mid-persist (seconds), however old createdAt is.
  const paymentDelayed =
    !isUnfulfilled && checkoutSession.status !== "COMPLETED" && Date.now() - checkoutSession.createdAt.getTime() > PENDING_DELAYED_MS
  return { resolvedRef: ref, paymentUnfulfilled: isUnfulfilled, paymentPending: !isUnfulfilled, paymentDelayed }
}

function UnfulfilledNotice({ eventTitle, churchEmail }: Readonly<{ eventTitle: string; churchEmail: string }>) {
  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8 text-center">
        <div aria-hidden="true" className="text-4xl mb-4">⚠️</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">We couldn&apos;t complete your registration</h1>
        <p className="text-muted-foreground">
          Your payment reached us, but we were unable to register you for {eventTitle} — the
          event may have filled up. You are <strong>not</strong> registered. Please contact us{churchEmail.trim() ? ` at ${churchEmail.trim()}` : ""} and we&apos;ll sort this out for you.
        </p>
      </div>
    </div>
  )
}

/**
 * "Payment received, still finalising" notice. Once the checkout is older than
 * PENDING_DELAYED_MS the copy stops promising an imminent email.
 * @param churchEmail contact address shown to the payer
 * @param delayed whether the pending state has lasted unusually long
 * @returns the pending notice card
 */
function PendingNotice({ churchEmail, delayed }: Readonly<{ churchEmail: string; delayed?: boolean }>) {
  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8 text-center">
        <div aria-hidden="true" className="text-4xl mb-4">⏳</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">Payment received</h1>
        <p className="text-muted-foreground">
          {delayed
            ? `Your confirmation is taking longer than usual. Some payments take a few days to clear. If you have not received a confirmation email within a few days, contact us${churchEmail.trim() ? ` at ${churchEmail.trim()}` : ""}`
            : `Your confirmation is being finalised — check your email shortly. ${contactUsSentence(churchEmail)}`.trim()}
        </p>
      </div>
    </div>
  )
}

function NotFoundNotice({ churchEmail }: Readonly<{ churchEmail: string }>) {
  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8 text-center">
        <div aria-hidden="true" className="text-4xl mb-4">🔍</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">Registration not found</h1>
        <p className="text-muted-foreground">
          We couldn&apos;t find a registration for this link. Please check the link from your
          confirmation, or register again.
        </p>
        {churchEmail.trim() && (
          <p className="text-xs text-muted-foreground mt-6">{contactUsSentence(churchEmail)}</p>
        )}
      </div>
    </div>
  )
}

function CancelledNotice({ eventTitle, churchEmail }: Readonly<{ eventTitle: string; churchEmail: string }>) {
  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8 text-center">
        <div aria-hidden="true" className="text-4xl mb-4">🚫</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">Registration cancelled</h1>
        <p className="text-muted-foreground">
          This registration for {eventTitle} has been cancelled. No payment is
          due. If you believe this is a mistake, please contact us{churchEmail.trim() ? ` at ${churchEmail.trim()}` : " at the church office"}.
        </p>
      </div>
    </div>
  )
}

// Add-to-calendar — one-off events only (recurring events have no date).
function buildCalendarLinks(
  event: { date: Date | null; endDate: Date | null; title: string; description: string | null; location: string | null },
  publicToken: string,
): { gcalUrl: string; icsDataUri: string } | null {
  if (!event.date) return null
  const start = event.date
  const end = event.endDate ?? new Date(start.getTime() + 2 * 60 * 60 * 1000)
  const gcalUrl = googleCalendarUrl({
    title: event.title,
    details: event.description ?? undefined,
    location: event.location ?? undefined,
    start,
    end,
  })
  const ics = buildIcs({
    uid: publicToken,
    title: event.title,
    description: event.description ?? undefined,
    location: event.location ?? undefined,
    start,
    end,
  })
  const icsDataUri = `data:text/calendar;base64,${Buffer.from(ics, "utf8").toString("base64")}`
  return { gcalUrl, icsDataUri }
}

type RegistrationSummaryProps = Readonly<{
  registration: {
    firstName: string
    lastName: string
    totalAmount: import("@/lib/generated/prisma/client").Prisma.Decimal | string | number
    items: { id: number; quantity: number; ticketType: { name: string } }[]
  }
  freeCount: number
}>

function RegistrationSummary({ registration, freeCount }: RegistrationSummaryProps) {
  return (
    <div className="mb-6">
      <p className="text-sm text-muted-foreground mb-1">
        <strong>{registration.firstName} {registration.lastName}</strong>
      </p>
      {registration.items.map(item => (
        <p key={item.id} className="text-sm text-muted-foreground">
          {item.quantity}× {item.ticketType.name}
        </p>
      ))}
      <p className="font-bold text-foreground mt-2">
        Total: {fmtAUD(centsToNumber(toCents(registration.totalAmount)))}
      </p>
      {freeCount > 0 && (
        <p className="text-sm text-success mt-1">
          Family waiver applied — {freeCount} member{freeCount === 1 ? "" : "s"} free.
        </p>
      )}
    </div>
  )
}

type PaymentStatusBlockProps = Readonly<{
  registration: {
    paymentStatus: string
    paymentRef: string | null
    publicToken: string
    totalAmount: import("@/lib/generated/prisma/client").Prisma.Decimal | string | number
  }
  event: { bankBsb: string | null; bankAccount: string | null; bankAccountName: string | null; onlinePaymentEnabled: boolean; passCardFee: boolean }
  resolvedRef: string
  isFree: boolean
  /** Exact card fee in cents shown on the pay-now button, or 0 when none/unknown. */
  feeCents: number
  churchName: string
  churchEmail: string
  slug: string
}>

function PaymentStatusBlock({ registration, event, resolvedRef, isFree, feeCents, churchName, churchEmail, slug }: PaymentStatusBlockProps) {
  if (registration.paymentStatus === "PAID") {
    // Already paid by card (#Stripe event payments) — the church bank
    // BSB/account is pay-later instructions and must not be shown
    // alongside a registration that's already settled.
    return (
      <div className="bg-muted rounded-xl border border-border p-5 text-center">
        {/* PAID is set by two paths: the Stripe webhook (stamps paymentRef =
            PaymentIntent id) and the admin markRegistrationPaid action for a
            reconciled bank transfer (no paymentRef). Only claim "by card"
            when a paymentRef proves it — otherwise a bank-transfer payer
            reopening this link would be wrongly told they paid by card
. */}
        <p className="text-sm font-semibold text-foreground">
          {registration.paymentRef ? "Paid by card" : "Payment received"}
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          {fmtAUD(centsToNumber(toCents(registration.totalAmount)))} received — no further payment needed.
        </p>
      </div>
    )
  }

  if (isFree) {
    // A free ($0) registration stays PENDING (no payment ever occurs) —
    // showing bank-transfer instructions for $0.00 is nonsensical.
    return (
      <div className="bg-muted rounded-xl border border-border p-5 text-center">
        <p className="text-sm font-semibold text-foreground">No payment required</p>
        <p className="text-xs text-muted-foreground mt-1">
          This registration is free — there is nothing further to pay.
        </p>
      </div>
    )
  }

  // Events published before the save rule existed can have no bank details;
  // do not tell the registrant to transfer with no account shown.
  if (!hasBankDetails(event.bankBsb, event.bankAccount)) {
    const cardAvailable = event.onlinePaymentEnabled && stripeConfigured()
    return (
      <div className="bg-muted rounded-xl border border-border p-5 text-center">
        {/* The office-will-send sentence is only true when card is not an option. */}
        {!cardAvailable && <p className="text-sm text-foreground">{OFFICE_WILL_SEND_PAYMENT_DETAILS}</p>}
        <p className="text-xs text-muted-foreground mt-1">
          Amount owed: <span className="font-bold text-foreground">{fmtAUD(centsToNumber(toCents(registration.totalAmount)))}</span>
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          Your reference: <span className="font-bold text-primary">{resolvedRef}</span>
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          Amount owed: <span className="font-bold text-foreground">{fmtAUD(centsToNumber(toCents(registration.totalAmount)))}</span>
        </p>
        {cardAvailable && (
          <PayNowButton slug={slug} publicToken={registration.publicToken} passCardFee={event.passCardFee} feeLabel={feeCents > 0 ? fmtAUD(centsToNumber(feeCents)) : null} churchEmail={churchEmail} />
        )}
      </div>
    )
  }

  return (
    <div className="bg-muted rounded-xl border border-border p-5">
      <p className="text-xs font-semibold text-muted-foreground mb-3">Bank transfer details</p>
      <div className="flex flex-col gap-2 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Account name</span>
          <span className="font-semibold text-foreground">{event.bankAccountName?.trim() || churchName}</span>
        </div>
        {event.bankBsb && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">BSB</span>
            <span className="font-semibold text-foreground">{event.bankBsb}</span>
          </div>
        )}
        {event.bankAccount && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">Account number</span>
            <span className="font-semibold text-foreground">{event.bankAccount}</span>
          </div>
        )}
        <div className="flex justify-between">
          <span className="text-muted-foreground">Reference</span>
          <span className="font-bold text-primary">{resolvedRef}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Amount</span>
          <span className="font-bold text-foreground">
            {fmtAUD(centsToNumber(toCents(registration.totalAmount)))}
          </span>
        </div>
      </div>
      {event.onlinePaymentEnabled && stripeConfigured() && (
        <PayNowButton slug={slug} publicToken={registration.publicToken} passCardFee={event.passCardFee} feeLabel={feeCents > 0 ? fmtAUD(centsToNumber(feeCents)) : null} churchEmail={churchEmail} />
      )}
    </div>
  )
}

function OrganizersList({ organizers }: Readonly<{ organizers: Organizer[] }>) {
  if (organizers.length === 0) return null
  return (
    <div className="mt-5 rounded-xl border border-border bg-muted p-5">
      <p className="mb-3 text-xs font-semibold text-muted-foreground">
        {organizers.length === 1 ? "Organiser" : "Organisers"}
      </p>
      <div className="flex flex-col gap-1 text-sm">
        {organizers.map((o, i) => (
          <div key={i} className="flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">{o.name}</span>
            {o.phone && (
              <a href={`tel:${o.phone.replace(/\s+/g, "")}`} className="text-primary underline">
                {o.phone}
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function ContactFooter({ isSettled, churchEmail }: Readonly<{ isSettled: boolean; churchEmail: string }>) {
  const text = isSettled
    ? contactUsSentence(churchEmail)
    : `Your spot is held for 7 days pending payment. ${contactUsSentence(churchEmail)}`.trim()
  if (!text) return null
  return <p className="text-xs text-muted-foreground mt-4 text-center">{text}</p>
}

export default async function SuccessPage(props: Readonly<Props>) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  // Church identity from configured settings, mirroring other pages — not hardcoded.
  const { name: churchName, email: churchEmail } = await getChurchSettings()
  // A duplicated query param (?token=a&token=b) arrives as an array, so `token`
  // is typed string but can be string[] at runtime — `.startsWith` on an array
  // throws an unhandled TypeError (500). Take the first value defensively;
  // ref feeds a Prisma filter, so normalise it the same way.
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)
  const ref = first(searchParams.ref) ?? ""
  const token = first(searchParams.token)
  // Stripe redirects the pay-now flow back with ?token={CHECKOUT_SESSION_ID}
  // (a cs_... id) instead of our own ?ref= registration token.
  const cardToken = token?.startsWith("cs_") ? token : null

  // A present but malformed ref is refused before the throttle bucket or any lookup.
  if (ref && !isPublicToken("registration", ref)) return <NotFoundNotice churchEmail={churchEmail} />

  const event = await prisma.event.findUnique({
    where: { slug: params.slug },
    select: {
      id: true, title: true, isPublished: true, bankBsb: true, bankAccount: true, bankAccountName: true,
      date: true, endDate: true, description: true, location: true,
      familyWaiverEnabled: true, familyWaiverThreshold: true, organizers: true,
      onlinePaymentEnabled: true, passCardFee: true,
    },
  })
  // isPublished guard: without it, any valid slug — including drafts —
  // exposes the church bank BSB/account on this unauthenticated page.
  if (!event?.isPublished) notFound()

  const rateLimited = await checkSuccessPageRateLimit(ref, cardToken, churchEmail)
  if (rateLimited) return rateLimited

  const { resolvedRef, paymentPending, paymentUnfulfilled, paymentDelayed } = await resolveCardPaymentRef(cardToken, ref, event.id)

  if (paymentUnfulfilled) return <UnfulfilledNotice eventTitle={event.title} churchEmail={churchEmail} />
  if (paymentPending) return <PendingNotice churchEmail={churchEmail} delayed={paymentDelayed} />

  // Look up by the opaque CSPRNG token, never the sequential id, so REG-1..N
  // cannot be enumerated; still event-scoped to block cross-event lookups.
  const registration = !resolvedRef
    ? null
    : await prisma.registration.findFirst({
        // Link expiry (30 days, re-armed by a staff reminder) lives in registrationLinkWhere, shared with the pay-now action.
        where: registrationLinkWhere(resolvedRef, event.id),
        // paymentStatus is a plain scalar so it rides along with `include`
        // (not select-based) — used below to gate the bank-transfer block so
        // a card-paid registration doesn't leak "please pay by bank" details.
        include: { items: { include: { ticketType: true } } },
      })

  // A non-matching (mistyped, hand-crafted, or legacy REG-<id>) ref must not
  // render the "registered" confirmation + bank details with the bogus ref as
  // the payment reference — the visitor could pay under an unknown reference
  //. Show an explicit not-found message instead.
  if (!registration) return <NotFoundNotice churchEmail={churchEmail} />

  // A cancelled registration (refund/dispute → CANCELLED, or admin cancel) must
  // not render as an active booking: otherwise the registrant sees
  // "You're registered!" + bank-transfer details instructing them to pay for a
  // seat that no longer exists. Show an explicit cancelled state instead.
  if (registration.paymentStatus === "CANCELLED") {
    return <CancelledNotice eventTitle={event.title} churchEmail={churchEmail} />
  }

  const calendarLinks = buildCalendarLinks(event, registration.publicToken)

  const { freeCount } = computeFamilyWaiver(
    registration.items.map((item) => ({
      unitPriceCents: toCents(item.ticketType.price),
      quantity: item.quantity,
      countsTowardWaiver: item.ticketType.countsTowardWaiver,
    })),
    {
      enabled: event.familyWaiverEnabled,
      threshold: event.familyWaiverThreshold,
    },
  )

  // Dedupe hit: the submit was a repeat of an existing registration
  // (same event + email within the dedupe window) so no new row was created —
  // this page is showing the EXISTING booking. Cosmetic banner only; ?dup is
  // user-controllable and carries no security surface.
  const isDuplicate = searchParams.dup === "1"
  // Confirmation email was throttled/over budget (?mail=0, cosmetic like ?dup).
  const mailSkipped = searchParams.mail === "0"

  // Free ($0) registrations stay PENDING (no card/bank payment ever occurs) —
  // mirror the confirmation email's guard (eventRegistration.ts: PENDING &&
  // totalAmount > 0) so a $0 PENDING registration doesn't render the
  // bank-transfer block ("Amount $0.00", BSB/account) or the 7-day-hold
  // footer.
  const totalCents = toCents(registration.totalAmount)
  const isFree = totalCents === 0
  // Same exact fee checkout will add (shared helper with the fundraiser page); only worth computing when the pay-now button can show.
  const canPayByCard = registration.paymentStatus !== "PAID" && !isFree && event.onlinePaymentEnabled && stripeConfigured()
  const feeCents = canPayByCard ? await fundraiserSurchargeCents(totalCents, event.passCardFee) : 0

  const organizers = (Array.isArray(event.organizers) ? event.organizers : []) as unknown as Organizer[]

  return (
    <div className="max-w-lg mx-auto py-12 px-4">
      <div className="bg-card rounded-2xl border border-border p-8">
        {isDuplicate && (
          <div role="alert" className="mb-6 rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm text-warning">
            <p className="font-semibold">You&apos;re already registered with this email.</p>
            <p className="mt-1">
              This is your existing booking — a new one wasn&apos;t created. To add attendees or
              change it, contact us{churchEmail.trim() ? ` at ${churchEmail.trim()}` : " at the church office"}.
            </p>
          </div>
        )}
        {mailSkipped && !isDuplicate && (
          <div role="status" className="mb-6 rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm text-warning">
            <p className="font-semibold">A confirmation email may not have been sent.</p>
            <p className="mt-1">
              Your registration is saved. Keep this page or its check-in code, or contact us{churchEmail.trim() ? ` at ${churchEmail.trim()}` : " at the church office"}.
            </p>
          </div>
        )}
        <div aria-hidden="true" className="text-4xl mb-4">🎉</div>
        <h1 className="text-2xl font-bold text-foreground mb-2">You&apos;re registered!</h1>
        <p className="text-muted-foreground mb-6">{event.title}</p>

        {registration && <RegistrationSummary registration={registration} freeCount={freeCount} />}

        <div className="mb-6 flex flex-col items-center rounded-xl border border-border bg-muted p-5">
          <p className="mb-3 text-xs font-semibold text-muted-foreground">Check-in code</p>
          <div className="rounded-lg bg-card p-3">
            <QrCode value={registration.publicToken} title={`Check-in code ${registration.publicToken}`} />
          </div>
          <p className="mt-3 text-center text-xs text-muted-foreground">Show this at check-in</p>
        </div>

        <PaymentStatusBlock
          registration={registration}
          event={event}
          resolvedRef={resolvedRef}
          isFree={isFree}
          feeCents={feeCents}
          churchName={churchName}
          churchEmail={churchEmail}
          slug={params.slug}
        />

        {calendarLinks && (
          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            <a
              href={calendarLinks.gcalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 rounded-lg bg-primary px-4 py-2 text-center text-sm font-semibold text-primary-foreground hover:opacity-90"
            >
              Add to Google Calendar
            </a>
            <a
              href={calendarLinks.icsDataUri}
              download="event.ics"
              className="flex-1 rounded-lg border border-border px-4 py-2 text-center text-sm font-semibold text-foreground hover:bg-muted"
            >
              Download .ics
            </a>
          </div>
        )}

        <OrganizersList organizers={organizers} />

        <ContactFooter isSettled={registration.paymentStatus === "PAID" || isFree} churchEmail={churchEmail} />
      </div>
    </div>
  )
}
