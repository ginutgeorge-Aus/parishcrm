"use server"

import { randomUUID } from "node:crypto"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { revalidatePath } from "next/cache"
import { requireRole } from "@/lib/requireRole"
import { prisma } from "@/lib/prisma"
import { serializableWrite } from "@/lib/serializableWrite"
import { canEdit } from "@/lib/roleGuard"
import { logAudit, logAuditTx } from "@/lib/audit"
import { assertNotDemo } from "@/lib/demoMode"
import { dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { isValidPgId } from "@/lib/validation"
import { sendVenueUsageRequestEmail, EMAIL_NOT_CONFIGURED } from "@/lib/email"
import { getChurchSettings } from "@/lib/churchSettings"
import { getEmailTemplate } from "@/lib/emailTemplateStore"
import { sydneyToday, sydneyTodayYMD } from "@/lib/dates"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { MAX_ROWS_PER_MONTH, bookingRecipients, loadActor } from "@/lib/venueInvoice"
import { UNSENT_FILTER } from "@/lib/venueApproval"
import { autoSendLabel } from "@/lib/venueSchedule"
import {
  buildBookingRequestEmail, formatUsageLine, isValidMonth, monthCompleteness, monthRange, utcDateToYmd,
  BOOKING_CLAIM_LEASE_MS, VENUE_MAIL_THROTTLED_MSG, VENUE_MAIL_USER_LIMIT, VENUE_MAIL_USER_WINDOW_MS,
} from "@/lib/venueUsage"

/** One not-yet-asked REQUESTED date the secretary can tick for the booking request. */
type BookingCandidate = { id: number; date: string; startTime: string; endTime: string; purpose: string | null }

/** Everything the "Request booking" dialog needs. */
export type BookingRequestPreview = {
  candidates: BookingCandidate[]
  selectedIds: number[]
  asked: { id: number; date: string; askedOn: string }[]
  /** Dates whose request is being sent right now (claim inside its lease). */
  inProgress: { id: number; date: string }[]
  booked: string[]
  subject: string
  text: string
  to: string
  cc: string
  replyTo: string
  blockedReason: string | null
}

/**
 * Role + feature gate shared by the booking actions.
 * @returns the session, venue settings and acting user id, or `{ error }`
 */
async function gate() {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const { session } = gate
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" } as const
  return { session, settings, userId: gate.actor } as const
}

/** Time the lease must still have left at the pre-send check, so an SMTP send can finish inside it. */
const SEND_LEASE_MARGIN_MS = 60_000

/**
 * Rows a booking request may claim: never asked, or asked by a request whose claim lease expired unconfirmed.
 * @param now the claim time the lease is measured from
 * @returns the `OR` filter to merge into a VenueUsage where clause
 */
function askableFilter(now: Date) {
  return { OR: [{ bookingRequestedAt: null }, { bookingClaimedAt: { lt: new Date(now.getTime() - BOOKING_CLAIM_LEASE_MS) } }] }
}

/**
 * REQUESTED, askable rows dated today (Sydney) or later (all months), oldest first. A past date is never asked for.
 * @param now the lease clock
 */
function loadCandidates(now: Date) {
  return prisma.venueUsage.findMany({
    where: { status: "REQUESTED", ...askableFilter(now), date: { gte: sydneyToday() } },
    orderBy: [{ date: "asc" }, { startTime: "asc" }],
    take: MAX_ROWS_PER_MONTH,
    select: { id: true, date: true, startTime: true, endTime: true, purpose: true },
  })
}

/** CONFIRMED rows from today (Sydney) on: "already booked", for reference in the request. */
function loadBooked() {
  return prisma.venueUsage.findMany({
    where: { status: "CONFIRMED", date: { gte: sydneyToday() } },
    orderBy: [{ date: "asc" }, { startTime: "asc" }],
    take: MAX_ROWS_PER_MONTH,
    select: { date: true, startTime: true, endTime: true, status: true },
  })
}

/**
 * Preview the booking-request email (`canEdit`; feature must be enabled).
 * @param ids ticked candidate ids; omitted = every candidate ticked
 */
export async function getBookingRequestPreview(ids?: number[]): Promise<BookingRequestPreview | { error: string }> {
  const g = await gate()
  if (g.error !== undefined) return { error: g.error }
  // #80: same bound as sendBookingRequest, so a client cannot push an unbounded id list through the filter.
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_ROWS_PER_MONTH || !ids.every(isValidPgId))) return { error: "Invalid booking" }
  const now = new Date() // one clock for every lease boundary below, so a row falls in exactly one bucket
  const [candidates, asked, inProgress, booked, actor, church, template] = await Promise.all([
    loadCandidates(now),
    prisma.venueUsage.findMany({
      // Confirmed sends only: a claim still in flight (or expired unconfirmed) is not "asked" (AUD-4-28).
      where: { status: "REQUESTED", bookingRequestedAt: { not: null }, bookingClaimedAt: null, date: { gte: sydneyToday() } },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
      take: MAX_ROWS_PER_MONTH,
      select: { id: true, date: true, bookingRequestedAt: true },
    }),
    // A claim inside its lease is a send in flight: neither a candidate nor "asked" yet (AUD-4-28 follow-up).
    prisma.venueUsage.findMany({
      where: { status: "REQUESTED", bookingClaimedAt: { gte: new Date(now.getTime() - BOOKING_CLAIM_LEASE_MS) }, date: { gte: sydneyToday() } },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
      take: MAX_ROWS_PER_MONTH,
      select: { id: true, date: true },
    }),
    loadBooked(),
    loadActor(g.userId),
    getChurchSettings(),
    getEmailTemplate("venueBookingRequest"),
  ])
  const selected = ids !== undefined ? candidates.filter((c) => ids.includes(c.id)) : candidates
  const { to, cc, replyTo } = bookingRecipients(g.settings, actor)
  const mail = buildBookingRequestEmail({
    churchName: church.name, venueName: g.settings.venueName, contactName: g.settings.contactName,
    requested: selected.map((c) => ({ ...c, status: "REQUESTED" })), booked, senderName: actor.name, template,
  })
  let blockedReason: string | null = null
  if (!to) blockedReason = "Set the venue contact email in Settings first"
  else if (selected.length === 0) blockedReason = "Tick at least one date"
  return {
    candidates: candidates.map((c) => ({
      id: c.id, date: utcDateToYmd(c.date), startTime: c.startTime, endTime: c.endTime, purpose: c.purpose,
    })),
    selectedIds: selected.map((c) => c.id),
    asked: asked.map((a) => ({
      id: a.id, date: utcDateToYmd(a.date), askedOn: a.bookingRequestedAt ? sydneyTodayYMD(a.bookingRequestedAt) : "",
    })),
    inProgress: inProgress.map((r) => ({ id: r.id, date: utcDateToYmd(r.date) })),
    booked: booked.map(formatUsageLine),
    subject: mail.subject,
    text: mail.text,
    to,
    cc: cc.join(", "),
    replyTo,
    blockedReason,
  }
}

/**
 * Put claimed rows back to "not yet asked" (only rows still carrying this run's claim id: a timestamp alone can
 * collide with a second request that claimed in the same millisecond).
 * @param ids claimed row ids
 * @param claimId the unique fence value this run wrote
 */
async function releaseClaim(ids: number[], claimId: string): Promise<void> {
  await prisma.venueUsage.updateMany({ where: { id: { in: ids }, bookingClaimId: claimId }, data: { bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null } })
}

/**
 * Run a post-send write that must never throw: one retry for a transient DB error, then log and carry on.
 * @param write the DB write
 * @param failure log message used when both attempts fail
 * @returns the write result, or `undefined` when both attempts failed
 */
async function bestEffortWrite<T>(write: () => Promise<T>, failure: string): Promise<T | undefined> {
  try {
    return await write()
  } catch {
    try {
      return await write() // one retry for a transient DB error before giving up
    } catch (err) {
      console.error(failure, err)
      return undefined
    }
  }
}

/**
 * Confirm this run's claim once the email went: clear the claim lease so the dates stay "asked" for good
 * (AUD-4-28). Keyed on the claim id, so a run whose lease expired and was re-claimed never confirms the newer claim.
 * If it fails, the lease expires and the dates can be asked again (a possible duplicate email beats a silent lock).
 * @param ids claimed row ids
 * @param claimId the unique fence value this run wrote
 */
async function confirmClaim(ids: number[], claimId: string): Promise<void> {
  const res = await bestEffortWrite(
    () => prisma.venueUsage.updateMany({ where: { id: { in: ids }, bookingClaimId: claimId }, data: { bookingClaimedAt: null } }),
    "Venue booking request sent but claim not confirmed; the dates can be asked again after the lease expires",
  )
  if (res && res.count !== ids.length) {
    console.warn(`Venue booking request lease lost: confirmed ${res.count} of ${ids.length} rows; another request may have re-claimed and sent the same dates`)
  }
}

/**
 * Record that the venue has now been told about these rows (first time only; never reset by edits).
 * Runs after the email went, so it never throws: the write is retried once, then a failure is logged and the send still counts.
 * @param ids rows the sent request included
 */
async function markVenueNotified(ids: number[]): Promise<void> {
  await bestEffortWrite(
    () => prisma.venueUsage.updateMany({ where: { id: { in: ids }, venueNotifiedAt: null }, data: { venueNotifiedAt: new Date() } }),
    "Venue booking request sent but venueNotifiedAt not recorded",
  )
}

/**
 * Audit-log after the outcome is decided, without ever throwing. Audit-only (email sent/failed; the
 * venueNotifiedAt stamp is a separate best-effort write), so it stays on `logAudit`, not `logAuditTx`.
 * @param userId acting user id
 * @param action audit action name
 * @param ids booking ids concerned
 */
async function auditBookingRequest(userId: number, action: string, ids: number[]): Promise<void> {
  try {
    await logAudit(userId, action, "VenueUsage", undefined, { count: ids.length, ids })
  } catch (err) {
    console.error("Venue booking request audit failed", err)
  }
}

/**
 * Email the venue a booking request for the ticked dates (`canEdit`; blocked in demo mode).
 * Claims the rows first (conditional `updateMany`) so a double-click cannot email twice, then re-reads the
 * claimed rows and builds the email from them (so a concurrent edit is never emailed with stale values), and
 * releases only its own claim (matched on a unique per-request id) if the send fails. On success it confirms the claim
 * (clears `bookingClaimedAt`) and stamps `venueNotifiedAt` (first time only). A claim never confirmed expires after
 * `BOOKING_CLAIM_LEASE_MS`, so a crash mid-request does not leave its dates locked as "asked" (AUD-4-28).
 * @param ids ticked VenueUsage ids (1 to 200)
 */
export async function sendBookingRequest(ids: number[]): Promise<{ success: string } | { error: string }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const g = await gate()
  if (g.error !== undefined) return { error: g.error }
  if (!Array.isArray(ids)) return { error: "Invalid booking" }
  if (ids.length === 0) return { error: "Tick at least one date" }
  if (ids.length > MAX_ROWS_PER_MONTH || !ids.every(isValidPgId)) return { error: "Invalid booking" }
  if (!g.settings.contactEmail) return { error: "Set the venue contact email in Settings first" }

  const claimAt = new Date()
  const askable = askableFilter(claimAt)
  const [candidates, actor, church, template] = await Promise.all([
    prisma.venueUsage.findMany({
      where: { id: { in: ids }, status: "REQUESTED", ...askable },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
      select: { id: true, date: true, startTime: true, endTime: true, status: true },
    }),
    loadActor(g.userId), getChurchSettings(), getEmailTemplate("venueBookingRequest"),
  ])
  if (candidates.length === 0) return { error: "Those dates were already requested. Refresh the page." }
  const claimedIds = candidates.map((c) => c.id)
  const claimId = randomUUID()
  const claim = await prisma.venueUsage.updateMany({
    where: { id: { in: claimedIds }, status: "REQUESTED", ...askable },
    data: { bookingRequestedAt: claimAt, bookingClaimId: claimId, bookingClaimedAt: claimAt },
  })
  if (claim.count !== claimedIds.length) {
    if (claim.count > 0) await releaseClaim(claimedIds, claimId)
    return { error: "Those dates were already requested. Refresh the page." }
  }
  // Per-user throttle on outbound venue mail (stops an accidental burst of requests to the venue). Charged only after the
  // claim succeeds, so "already requested" exits never burn allowance; a throttled request releases its own claim.
  let throttled: boolean
  let mailWindow: Date | null = null
  try {
    const charge = await dbRateLimitCharge(`venue-mail:${g.userId}`, VENUE_MAIL_USER_LIMIT, VENUE_MAIL_USER_WINDOW_MS)
    throttled = !charge.allowed
    mailWindow = charge.windowResetAt
  } catch (e) {
    await releaseClaim(claimedIds, claimId)
    throw e
  }
  if (throttled) {
    await releaseClaim(claimedIds, claimId)
    return { error: VENUE_MAIL_THROTTLED_MSG }
  }
  let leaseLost = false
  let sendAttempted = false
  try {
    // Build the email from the rows as they are NOW the claim is held: an edit that committed between the first
    // read and the claim (before the venue-known lock applied) is otherwise emailed with its old date or times.
    const claimed = await prisma.venueUsage.findMany({
      where: { id: { in: claimedIds }, bookingClaimId: claimId, status: "REQUESTED" },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
      select: { id: true, date: true, startTime: true, endTime: true, status: true },
    })
    if (claimed.length !== claimedIds.length) throw new Error("claimed rows changed")
    // Reference list of confirmed bookings is read after the claim so it is as fresh as the requested rows.
    const booked = await loadBooked()
    const { to, cc, replyTo } = bookingRecipients(g.settings, actor)
    const mail = buildBookingRequestEmail({
      churchName: church.name, venueName: g.settings.venueName, contactName: g.settings.contactName,
      requested: claimed, booked, senderName: actor.name, template,
    })
    // Lease check just before the send: the claim must still carry our id AND still be inside its lease, else another
    // request may already be free to re-claim (and send) these rows while ours is mid-send.
    const held = await prisma.venueUsage.count({
      where: { id: { in: claimedIds }, bookingClaimId: claimId, bookingClaimedAt: { gte: new Date(Date.now() - BOOKING_CLAIM_LEASE_MS + SEND_LEASE_MARGIN_MS) } },
    })
    if (held !== claimedIds.length) {
      leaseLost = true
      throw new Error("booking claim lease lost before send")
    }
    sendAttempted = true
    await sendVenueUsageRequestEmail({ to, cc: cc.length ? cc.join(", ") : undefined, replyTo: replyTo || undefined, ...mail })
  } catch (err) {
    await releaseClaim(claimedIds, claimId)
    // Nothing was handed to the mail transport (rows changed, lease lost, build failed): give the slot back so a
    // no-send exit does not eat the user's venue-mail allowance. A failed send keeps its charge, except when no mail transport is configured (nothing left the building).
    if (!sendAttempted || (err as { code?: string } | null)?.code === EMAIL_NOT_CONFIGURED) await dbRateLimitRefund(`venue-mail:${g.userId}`, mailWindow).catch(() => {})
    await auditBookingRequest(g.userId, leaseLost ? "VENUE_BOOKING_REQUEST_LEASE_LOST" : "VENUE_BOOKING_REQUEST_FAILED", claimedIds)
    if (leaseLost) return { error: "Those dates were already requested. Refresh the page." }
    return { error: "Could not send the email. Check email settings and try again." }
  }
  await confirmClaim(claimedIds, claimId)
  await markVenueNotified(claimedIds)
  await auditBookingRequest(g.userId, "VENUE_BOOKING_REQUEST_SENT", claimedIds)
  revalidatePath("/venue-usage")
  return { success: `Booking request sent for ${claimedIds.length} ${claimedIds.length === 1 ? "date" : "dates"}` }
}

/**
 * Approve the current Sydney month for the automatic invoice request (`canEdit`).
 * Needs a contact email and a complete month; refuses once the request was sent.
 * Completeness is read and the approval written in one Serializable transaction (retried on conflict), so a booking
 * change racing the approval cannot leave a stale approval (AUD-4-29); the job re-checks at send time.
 * @param month "YYYY-MM", must be the current Sydney month
 */
export async function approveVenueMonth(month: string): Promise<{ success: string } | { error: string }> {
  const g = await gate()
  if (g.error !== undefined) return { error: g.error }
  if (!isValidMonth(month)) return { error: "Invalid month" }
  if (month !== sydneyTodayYMD().slice(0, 7)) return { error: "Only the current month can be approved" }
  if (!g.settings.contactEmail) return { error: "Set the venue contact email in Settings first" }
  const { start, end } = monthRange(month)
  const outcome = await serializableWrite(async (tx) => {
    const [rows, request] = await Promise.all([
      tx.venueUsage.findMany({ where: { date: { gte: start, lte: end } }, take: MAX_ROWS_PER_MONTH, select: { date: true, status: true } }),
      tx.venueUsageRequest.findUnique({ where: { month }, select: { status: true } }),
    ])
    if (request?.status === SendOutcome.SUCCESS) return "The invoice request for this month was already sent"
    if (!monthCompleteness(month, rows).complete) return "The month is not complete yet"
    const data = { approvedAt: new Date(), approvedById: g.userId }
    await tx.venueUsageRequest.upsert({ where: { month }, create: { month, ...data }, update: data })
    await logAuditTx(tx, g.userId, "VENUE_MONTH_APPROVED", "VenueUsageRequest", undefined, { month })
    return null
  }, { error: "Another change to the bookings was in progress. Please try again." })
  if (outcome) return typeof outcome === "string" ? { error: outcome } : outcome
  revalidatePath("/venue-usage")
  return { success: `Approved: the invoice request will be sent on ${autoSendLabel(month)}` }
}

/**
 * Withdraw an unsent approval (`canEdit`).
 * @param month "YYYY-MM"
 */
export async function withdrawVenueApproval(month: string): Promise<{ success: string } | { error: string }> {
  const g = await gate()
  if (g.error !== undefined) return { error: g.error }
  if (!isValidMonth(month)) return { error: "Invalid month" }
  const done = await prisma.$transaction(async (tx) => {
    const { count } = await tx.venueUsageRequest.updateMany({
      where: { month, approvedAt: { not: null }, ...UNSENT_FILTER },
      data: { approvedAt: null, approvedById: null },
    })
    if (count === 0) return false
    await logAuditTx(tx, g.userId, "VENUE_APPROVAL_WITHDRAWN", "VenueUsageRequest", undefined, { month })
    return true
  })
  if (!done) return { error: "There is no approval to withdraw" }
  revalidatePath("/venue-usage")
  return { success: "Approval withdrawn" }
}
