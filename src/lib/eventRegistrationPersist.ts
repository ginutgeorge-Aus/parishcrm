import { mintRegistrationToken } from "@/lib/registrationLink"
import { prisma } from "@/lib/prisma"
import { Prisma } from "@/lib/generated/prisma/client"
import { fmtAUD } from "@/lib/formatting"
import { APP_TIMEZONE, APP_LOCALE } from "@/lib/appConfig"
import { encrypt } from "@/lib/crypto"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { logAudit } from "@/lib/audit"
import { sendRegistrationConfirmationEmail } from "@/lib/email"
import { buildIcs, googleCalendarUrl } from "@/lib/ics"
import type { Organizer } from "@/lib/eventOrganizers"
import { getChurchSettings } from "@/lib/churchSettings"
import { isP2002, isP2034 } from "@/lib/validation"
import { spendFormNonce, purgeExpiredFormNonces } from "@/lib/formNonce"
import { FORM_ALREADY_SUBMITTED_MESSAGE } from "@/lib/formNonceMessages"
import type { PaymentStatus } from "@/lib/generated/prisma/enums"
import type { EventWithTickets, PricedRegistration } from "@/lib/eventRegistrationPricing"
import { serializationBackoffMs } from "@/lib/serializableWrite"

// Discriminated result the API route maps to a NextResponse. Transport concerns
// (per-IP rate limit, body-size cap, req.json()) stay in the route; this
// module owns the full validation → transaction → confirmation-email pipeline so
// it is unit-testable without a Next request and reusable by an admin flow.
export type RegisterResult =
  | { ok: true; ref: string; duplicate?: boolean; mailSkipped?: boolean }
  | { ok: false; status: number; error: string }

// Thrown inside the registration transaction when a capacity re-check fails.
class SoldOutError extends Error {}

// Thrown inside the registration transaction when a selected ticket type was
// deleted after validation but before this transaction's in-txn re-read
//. Distinct from SoldOutError/`cur.capacity === null` (unlimited) —
// `cur === null` means the row is gone, not that there's no limit; letting it
// fall through as "unlimited" would reach registrationItem.create with a
// dangling ticketTypeId and surface as an unhandled FK-constraint error.
class TicketUnavailableError extends Error {}

// Thrown inside the registration transaction when one email already holds
// MAX_PENDING_PER_EMAIL unpaid registrations for the event (seat hoarding).
class TooManyPendingError extends Error {}

/**
 * Thrown inside the registration transaction when the form's single-use nonce
 * was already spent (replayed token, #3312). Rolls the txn back: nothing written.
 */
class NonceReusedError extends Error {}

const MAX_TX_ATTEMPTS = 3

// AUD-2-03: live unpaid registrations one email may hold per event.
const MAX_PENDING_PER_EMAIL = 2

// AUD-2-03: confirmation-mail budgets for the public (unpaid) path. Persistent
// (Postgres) so a restart does not reset them. Over budget → the send is skipped,
// the registration still succeeds.
const MAIL_BUDGET_EVENT = { limit: 200, windowMs: 3_600_000 }
const MAIL_BUDGET_GLOBAL = { limit: 500, windowMs: 86_400_000 }

// Idempotency window. A second registration for the same event + email
// within this window is treated as an accidental double-submit (double-click,
// back-then-resubmit, or a network retry after a committed-but-lost response)
// and returns the original ref instead of creating a duplicate row. Kept short:
// those resubmits are near-instant, so a genuine later re-registration (e.g. a
// second household member) is still accepted after the window.
const DEDUPE_WINDOW_MS = 10 * 60 * 1000

export interface PaymentFields {
  paymentStatus: PaymentStatus
  paymentRef?: string
}

// The Serializable txn body: idempotency dedupe + authoritative capacity
// re-check + create. Split out of persistRegistration to keep the retry loop
// (and that function overall) under the cognitive-complexity limit. Runs
// entirely on `tx` — the transaction boundary is unchanged, just relocated.
async function runRegistrationTxn(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  event: EventWithTickets,
  priced: PricedRegistration,
  payment: PaymentFields,
): Promise<{ publicToken: string; duplicate: boolean }> {
  const { firstName, lastName, email, emailHash: emailHashValue, phone, normalizedAnswers, items, totalAmount, capacityChecks } = priced

  // Idempotency: if this event+email already registered within the
  // dedupe window, return the original ref instead of a second row. Inside
  // the Serializable txn so a concurrent double-click serialises — the 2nd
  // attempt hits a serialization conflict (P2034 → retry) and then sees the
  // 1st committed row here. CANCELLED prior regs don't block re-registering.
  const existing = await tx.registration.findFirst({
    where: {
      eventId: event.id,
      emailHash: emailHashValue,
      paymentStatus: { not: "CANCELLED" },
      createdAt: { gte: new Date(Date.now() - DEDUPE_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    select: { publicToken: true },
  })
  if (existing) {
    // Spend the nonce on this path too, so the same form token cannot be
    // replayed with a different email after a deduped first submit (#3312).
    // An already-spent nonce is fine here: this path writes no row, so a same-email
    // retry (lost response, back-then-resubmit) is a duplicate, as DEDUPE_WINDOW_MS promises.
    if (priced.formNonce) await spendFormNonce(tx, priced.formNonce)
    return { publicToken: existing.publicToken, duplicate: true }
  }

  // AUD-2-03 seat hoarding: unpaid registrations count against capacity, so
  // cap how many one email may hold per event. Paid (Stripe) rows never hit this.
  // Free, unlimited-capacity orders are exempt: they never leave PENDING, so the
  // cap would lock a shared household email out for good, and no seat can be
  // hoarded (dedupe + per-IP limits still apply). Free orders that touch a
  // capacity-limited ticket stay capped: those seats can be hoarded.
  const limitedSeats = capacityChecks.some((c) => event.ticketTypes.find((t) => t.id === c.ticketTypeId)?.capacity != null)
  if (payment.paymentStatus === "PENDING" && (totalAmount > 0 || limitedSeats)) {
    const pending = await tx.registration.count({
      where: { eventId: event.id, emailHash: emailHashValue, paymentStatus: "PENDING" },
    })
    if (pending >= MAX_PENDING_PER_EMAIL) throw new TooManyPendingError()
  }

  for (const c of capacityChecks) {
    // Re-read capacity INSIDE the txn, not the pre-txn snapshot: an admin
    // lowering a ticket-type's capacity while this request is in flight
    // must not be oversold against the old, higher limit ( TOCTOU).
    const cur = await tx.ticketType.findUnique({
      where: { id: c.ticketTypeId },
      select: { capacity: true },
    })
    // Distinguish "type removed" from "capacity cleared to null
    // (unlimited)" — the former must reject cleanly here
    // instead of falling through to registrationItem.create's FK.
    if (!cur) throw new TicketUnavailableError(c.name)
    if (cur.capacity == null) continue
    const agg = await tx.registrationItem.aggregate({
      // Authoritative re-check — exclude CANCELLED here too.
      where: {
        ticketTypeId: c.ticketTypeId,
        registration: { paymentStatus: { not: "CANCELLED" } },
      },
      _sum: { quantity: true },
    })
    const sold = agg._sum.quantity ?? 0
    if (sold + c.quantity > cur.capacity) throw new SoldOutError(c.name)
  }
  // Single-use form nonce (#3312): spend it only now, after dedupe and every
  // capacity check, and inside this txn. A sold-out/limit rejection rolls the
  // spend back so the user can retry the same form; a successful create keeps it,
  // so a replayed token can never create a second registration.
  if (priced.formNonce && !(await spendFormNonce(tx, priced.formNonce))) throw new NonceReusedError()
  const reg = await tx.registration.create({
    data: {
      eventId: event.id,
      // Opaque, unguessable ref — defeats REG-1..N enumeration of the
      // public success page. 16 bytes = 128 bits, @unique-enforced.
      publicToken: mintRegistrationToken(),
      firstName,
      lastName,
      // email + phone are PII submitted by unauthenticated public users;
      // encrypt at rest like Person.email.
      email: encrypt(email),
      // Blind index so the person-export matches this registration to a
      // member by an indexed lookup, not a full-table decrypt scan.
      emailHash: emailHashValue,
      phone: phone ? encrypt(phone) : null,
      // customAnswers can hold sensitive PII (dietary/medical/emergency
      // contact) — encrypt the whole serialized map at rest like the
      // family-update payload. Stored as a JSON string scalar.
      customAnswers: normalizedAnswers ? encrypt(JSON.stringify(normalizedAnswers)) : undefined,
      totalAmount,
      paymentStatus: payment.paymentStatus,
      paymentRef: payment.paymentRef ?? null,
    },
  })
  for (const item of items) {
    await tx.registrationItem.create({
      data: {
        registrationId: reg.id,
        ticketTypeId: item.ticketTypeId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        attendees: {
          create: item.attendeeNames.map((name, idx) => ({
            name,
            answers: item.perAttendeeAnswers[idx]
              ? encrypt(JSON.stringify(item.perAttendeeAnswers[idx]))
              : undefined,
          })),
        },
      },
    })
  }
  return { publicToken: reg.publicToken, duplicate: false }
}

// Classifies a thrown runRegistrationTxn error into its RegisterResult
// failure shape, or "retry" for a serialization conflict the caller should
// re-attempt. Rethrows anything else (an unexpected/transient DB error) —
// mirrors the original inline catch's fallthrough `throw e`.
function classifyPersistTxnError(e: unknown): { ok: false; status: number; error: string } | "retry" {
  if (e instanceof SoldOutError) {
    return { ok: false, status: 400, error: `${e.message} tickets sold out` }
  }
  if (e instanceof TooManyPendingError) {
    return { ok: false, status: 400, error: "Too many open registrations for this email. Please contact the office." }
  }
  if (e instanceof NonceReusedError) {
    return { ok: false, status: 400, error: FORM_ALREADY_SUBMITTED_MESSAGE }
  }
  if (e instanceof TicketUnavailableError) {
    return { ok: false, status: 400, error: `${e.message} is no longer available` }
  }
  if (isP2034(e)) return "retry"
  throw e
}

// Runs runRegistrationTxn with the Serializable-conflict retry loop, mapping
// its thrown sentinel errors to the RegisterResult failure shape. Split out
// of persistRegistration to keep that function's cognitive complexity down.
async function persistRegistrationRow(
  event: EventWithTickets,
  priced: PricedRegistration,
  payment: PaymentFields,
): Promise<{ ok: true; publicToken: string; duplicate: boolean } | { ok: false; status: number; error: string }> {
  // Serializable transaction with an in-txn capacity re-check. Two concurrent
  // last-seat registrations can no longer both pass: the second commit fails the
  // re-check (sold out) or hits a serialization conflict (P2034) and retries.
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await prisma.$transaction(
        (tx) => runRegistrationTxn(tx, event, priced, payment),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
      )
      return { ok: true, publicToken: result.publicToken, duplicate: result.duplicate }
    } catch (e) {
      // paymentRef is unique (AUD-6-11): a second row for the same PaymentIntent is the same charge
      // arriving twice (or a second booking for one payment). Hand back the booking that already holds it
      // as a duplicate so the webhook treats it as a redelivery and nothing is written twice.
      if (isP2002(e) && payment.paymentRef) {
        const holder = await prisma.registration.findUnique({
          where: { paymentRef: payment.paymentRef },
          select: { publicToken: true },
        })
        if (holder) return { ok: true, publicToken: holder.publicToken, duplicate: true }
      }
      const mapped = classifyPersistTxnError(e)
      if (mapped !== "retry") return mapped
      if (attempt < MAX_TX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, serializationBackoffMs(attempt)))
        continue
      }
      return { ok: false, status: 409, error: "Registration is busy, please try again" }
    }
  }
}

// Confirmation email — fire-and-forget. A send failure is logged and never
// blocks or fails the registration that already committed. Split out of
// persistRegistration to keep that function's cognitive complexity down.
/**
 * Builds and sends the registration confirmation email; never throws.
 * @param event event with tickets
 * @param priced validated, priced registration
 * @param payment payment fields
 * @param publicToken the registration's public token (calendar uid / payment reference)
 * @returns true when the email was handed to the mailer, false when it failed
 */
async function sendRegistrationConfirmation(
  event: EventWithTickets,
  priced: PricedRegistration,
  payment: PaymentFields,
  publicToken: string,
): Promise<boolean> {
  const { firstName, lastName, email, items, totalAmount } = priced
  try {
    // Calendar artifacts only for one-off events with a concrete date.
    let ics: { content: string; filename: string } | undefined
    let gcalUrl: string | undefined
    let dateLabel: string | undefined
    if (event.date) {
      const start = event.date
      const end = event.endDate ?? new Date(start.getTime() + 2 * 60 * 60 * 1000)
      ics = {
        content: buildIcs({
          uid: publicToken,
          title: event.title,
          description: event.description ?? undefined,
          location: event.location ?? undefined,
          start,
          end,
        }),
        filename: "event.ics",
      }
      gcalUrl = googleCalendarUrl({
        title: event.title,
        details: event.description ?? undefined,
        location: event.location ?? undefined,
        start,
        end,
      })
      dateLabel = start.toLocaleString(APP_LOCALE, {
        weekday: "short", day: "numeric", month: "short", year: "numeric",
        hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE,
      })
    }
    const { name: churchName } = await getChurchSettings()
    await sendRegistrationConfirmationEmail(email, {
      churchName,
      eventTitle: event.title,
      eventDateLabel: dateLabel,
      eventLocation: event.location ?? undefined,
      registrantName: `${firstName} ${lastName}`,
      items: items.map((it) => {
        const tt = event.ticketTypes.find((t) => t.id === it.ticketTypeId)
        return { quantity: it.quantity, ticketName: tt?.name ?? "Ticket", attendeeNames: it.attendeeNames }
      }),
      totalLabel: fmtAUD(totalAmount),
      waivedCount: priced.waivedCount,
      payment: payment.paymentStatus === "PENDING" && totalAmount > 0
        ? { bankBsb: event.bankBsb, bankAccount: event.bankAccount, bankAccountName: event.bankAccountName, reference: publicToken }
        : undefined,
      googleCalendarUrl: gcalUrl,
      organizers: Array.isArray(event.organizers)
        ? (event.organizers as unknown as Organizer[])
        : undefined,
      ics,
    })
    return true
  } catch (e) {
    // Log the error message only — a raw nodemailer/SMTP error object can
    // serialize the recipient address and message content into
    // log-reader-visible container logs (same rule as logger.ts).
    console.error("Registration confirmation email failed:", e instanceof Error ? e.message : String(e))
    return false
  }
}

/**
 * AUD-2-03: per-event and global confirmation-mail budgets for the public
 * (unpaid) path. Paid (Stripe) registrations bypass them: the payer must always
 * get a receipt. Fails closed: a budget-store error skips the send (registration
 * still succeeds). Warns once per exhausted window, no PII.
 * @param eventId event the registration belongs to
 * @param payment payment fields; only PENDING (public, unpaid) is budgeted
 * @returns true when the confirmation email may be sent
 */
async function withinMailBudgets(eventId: number, payment: PaymentFields): Promise<boolean> {
  if (payment.paymentStatus !== "PENDING") return true
  try {
    const { allowed: eventOk, windowResetAt: eventWindow } = await dbRateLimitCharge(`regmail:event:${eventId}`, MAIL_BUDGET_EVENT.limit, MAIL_BUDGET_EVENT.windowMs)
    if (!eventOk) {
      warnMailBudgetOnce(`event:${eventId}`, eventId)
      return false
    }
    const globalOk = await dbRateLimit("regmail:global", MAIL_BUDGET_GLOBAL.limit, MAIL_BUDGET_GLOBAL.windowMs)
    if (!globalOk) {
      warnMailBudgetOnce("global")
      // Global denied: give the event slot back so a church-wide cap does not
      // also drain this event's own budget.
      await dbRateLimitRefund(`regmail:event:${eventId}`, eventWindow)
    }
    return globalOk
  } catch (e) {
    console.error("Registration mail budget check failed:", e instanceof Error ? e.message : String(e))
    return false
  }
}

const warnedBudgets = new Map<string, number>()

/**
 * Records a mail-budget-exhausted event at most once per hour per scope: a
 * console warning plus a system audit row (`EVENT_MAIL_BUDGET_EXHAUSTED`) so
 * staff can see in the audit log that confirmation mail was skipped (#809/#805).
 * Audit write is best-effort, never blocks the registration, and is retried on the next skip if it fails. Dedupe is per process.
 * @param scope `global` or `event:<id>`; carries no personal data
 * @param eventId event id for an event-scoped denial; omitted for the global budget
 */
function warnMailBudgetOnce(scope: string, eventId?: number): void {
  const now = Date.now()
  if (now - (warnedBudgets.get(scope) ?? 0) < 3_600_000) return
  warnedBudgets.set(scope, now)
  console.warn(`Registration confirmation mail budget exhausted (${scope}); sends skipped until the window resets`)
  // A failed audit write must not silence the alert for the hour: clear the stamp so the next skip retries.
  void logAudit(null, "EVENT_MAIL_BUDGET_EXHAUSTED", eventId === undefined ? "System" : "Event", eventId, { scope })
    .then((ok) => { if (!ok) warnedBudgets.delete(scope) })
}

// Runs the Serializable txn (idempotency dedupe + authoritative capacity
// re-check + create) then fires the confirmation email. Email's bank-details
// block is shown only when paymentStatus === PENDING && totalAmount > 0.
/**
 * Persists a priced registration and sends the confirmation email when throttles allow.
 * @param event event with tickets
 * @param priced validated, priced registration
 * @param payment payment fields
 * @returns the new ref (`mailSkipped` when no email was sent), a duplicate marker, or a failure
 */
export async function persistRegistration(
  event: EventWithTickets,
  priced: PricedRegistration,
  payment: PaymentFields,
): Promise<RegisterResult> {
  const attempt = await persistRegistrationRow(event, priced, payment)
  if (!attempt.ok) return attempt
  const { publicToken, duplicate: isDuplicate } = attempt
  // Opportunistic purge of spent-nonce rows past their token lifetime; outside the txn, never blocks.
  if (priced.formNonce && !isDuplicate) {
    purgeExpiredFormNonces()
  }

  // Accidental resubmit within the window: the original already committed
  // and its confirmation email already sent — return the original ref, no new row
  // and no duplicate email.
  if (isDuplicate) return { ok: true, ref: publicToken, duplicate: true }

  // Recipient-keyed throttle: this endpoint is public and unauthenticated,
  // so cap confirmation sends per recipient address (5/hr) to stop it being used
  // as a spam relay / mail bomb against a chosen victim. Over the cap → skip the
  // send; the registration still succeeds. (The per-IP cap in the route bounds the POST.)
  const emailKey = `regmail:${priced.emailHash}`
  // Fails closed like the budgets below: a limiter-store error skips the send, never the registration.
  let charge: { allowed: boolean; windowResetAt: Date | null } = { allowed: false, windowResetAt: null }
  try {
    charge = await dbRateLimitCharge(emailKey, 5, 3_600_000)
  } catch (e) {
    console.error("Registration recipient throttle failed:", e instanceof Error ? e.message : String(e))
  }
  if (charge.allowed) {
    if (await withinMailBudgets(event.id, payment)) {
      const sent = await sendRegistrationConfirmation(event, priced, payment, publicToken)
      return sent ? { ok: true, ref: publicToken } : { ok: true, ref: publicToken, mailSkipped: true }
    }
    // The event/global budget denied: no mail goes out, so give the per-recipient
    // slot back rather than count a send that never happened.
    try {
      await dbRateLimitRefund(emailKey, charge.windowResetAt)
    } catch (e) {
      console.error("Registration recipient refund failed:", e instanceof Error ? e.message : String(e))
    }
  }

  // Throttled or over budget: the registration stands but no email went out.
  // Flag it so the success page can tell the registrant to keep the page/QR.
  return { ok: true, ref: publicToken, mailSkipped: true }
}
