"use server"

import { z } from "zod"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { revalidatePath } from "next/cache"
import { requireRole } from "@/lib/requireRole"
import { prisma } from "@/lib/prisma"
import { canEdit, isAdmin } from "@/lib/roleGuard"
import { logAudit, logAuditTx, logAuditManyTx } from "@/lib/audit"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { clearApprovalTx, monthOfDate, sentOrSendingMonthsTx, type SentMonths } from "@/lib/venueApproval"
import { getChurchSettings } from "@/lib/churchSettings"
import { sendVenueUsageRequestEmail } from "@/lib/email"
import type { VenueUsageSettings } from "@/lib/venueUsageSettings"
import { dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { assertNotDemo } from "@/lib/demoMode"
import { isP2025, isValidEmail, isValidPgId } from "@/lib/validation"
import { bookingRecipients, deliverInvoiceRequest, loadActor, MAX_ROWS_PER_MONTH, MONTH_FULL_ERROR, prepareInvoiceRequest } from "@/lib/venueInvoice"
import { autoSendLabel, autoSendMissed } from "@/lib/venueSchedule"
import { sydneyTodayYMD } from "@/lib/dates"
import { VENUE_MAIL_THROTTLED_MSG, VENUE_MAIL_USER_LIMIT, VENUE_MAIL_USER_WINDOW_MS, buildCancellationEmail, defaultStatusForDate, describeIncomplete, formatMonthLabel, isPastDay, monthRange, normaliseCcList, sundaysInMonth, utcDateToYmd } from "@/lib/venueUsage"
import type { VenueUsageLine } from "@/lib/venueUsage"
import type { Prisma } from "@/lib/generated/prisma/client"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { VENUE_CALENDAR_TOKEN_KEY } from "@/lib/venueCalendar"
import { logger } from "@/lib/logger"
import { serializableWrite as sharedSerializableWrite } from "@/lib/serializableWrite"
import {
  VENUE_BOOKING_STATUSES, isValidMonth, isValidYMD, totalHours,
  validateTimeRange, ymdToUtcDate, VENUE_USAGE_SETTING_KEYS,
} from "@/lib/venueUsage"
import type { ActionResultWithSuccess } from "./types"

const emptyToNull = (max: number) =>
  z.string().max(max, `Must be ${max} characters or fewer`).optional().transform((v) => v?.trim() || null)

const UsageSchema = z
  .object({
    date: z.string().refine(isValidYMD, "Enter a valid date"),
    startTime: z.string(),
    endTime: z.string(),
    status: z.enum(VENUE_BOOKING_STATUSES),
    purpose: emptyToNull(200),
    notes: emptyToNull(500),
  })
  .superRefine((v, ctx) => {
    const err = validateTimeRange(v.startTime, v.endTime)
    if (err) ctx.addIssue({ code: "custom", message: err, path: ["endTime"] })
  })

/** Client input for a usage row (date as "YYYY-MM-DD", times "HH:mm"). */
export type VenueUsageInput = z.input<typeof UsageSchema>

/** Everything the "Request invoice" panel needs for one month. */
export type VenueRequestPreview = {
  month: string
  subject: string
  text: string
  to: string
  cc: string
  replyTo: string
  rowCount: number
  totalHours: number
  /** Why Send is disabled, or null when sending is allowed. */
  blockedReason: string | null
  last: { status: string | null; sentAt: string | null; errorMessage: string | null } | null
  /** True when `month` is the current Sydney month (the only one that can be approved). */
  isCurrentMonth: boolean
  /** When the job sends this month's request, e.g. "1 November, 9:00 AM". */
  autoSendLabel: string
  approval: { approvedAt: string; approvedBy: string | null } | null
  canApprove: boolean
  /** Reasons the month is incomplete (empty when complete). */
  warnings: string[]
  autoSent: boolean
  /** True when the month was approved but the automatic send window passed without a send: send it by hand. */
  autoSendMissed: boolean
}

/** Result of a booking mutation; `approvalCleared` tells the UI to show the re-approve notice, `warning` a non-fatal problem. */
export type VenueMutationResult = { success: string; approvalCleared?: boolean; warning?: string } | { error: string }

/**
 * Success result carrying the approval-cleared flag and warning only when they apply.
 * @param success message
 * @param cleared months whose approval was cleared
 * @param warning optional non-fatal warning
 */
function mutationOk(success: string, cleared: string[], warning?: string): VenueMutationResult {
  return { success, ...(cleared.length ? { approvalCleared: true } : {}), ...(warning ? { warning } : {}) }
}

/**
 * "September 2026", "August and September 2026"-style list of month labels.
 * @param months "YYYY-MM" values, sorted
 */
function monthList(months: string[]): string {
  const names = months.map(formatMonthLabel)
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]
}

/**
 * Warning shown when a change alters the CONFIRMED rows of months whose invoice request was already sent, or is
 * being sent right now (the send is not redone either way).
 * @param m sent and in-flight months, each sorted
 * @returns the warning, or undefined when neither list has a month
 */
function sentMonthWarning(m: SentMonths): string | undefined {
  const parts: string[] = []
  if (m.sent.length) parts.push(`The invoice request for ${monthList(m.sent)} was already sent and won't be updated.`)
  if (m.sending.length) parts.push(`The invoice request for ${monthList(m.sending)} is being sent right now and may not include this change.`)
  if (parts.length === 0) return undefined
  return `${parts.join(" ")} Use "Send again" in the invoice request panel to resend it.`
}

/**
 * The warning for any of `months` whose invoice request was already sent or is in flight, or undefined when none is.
 * `clearApprovalTx` skips sent months, and an in-flight send has already read the rows, so a change to their
 * CONFIRMED rows is not reflected in what the venue receives. Runs inside the caller's transaction (see
 * {@link sentOrSendingMonthsTx}).
 * @param tx transaction client
 * @param months "YYYY-MM" values whose invoiced content (CONFIRMED rows: date, hours, status) changed
 */
async function sentMonthsWarning(tx: Prisma.TransactionClient, months: string[]): Promise<string | undefined> {
  if (months.length === 0) return undefined
  return sentMonthWarning(await sentOrSendingMonthsTx(tx, months))
}

/**
 * Whether adding `adding` rows to `month` would exceed {@link MAX_ROWS_PER_MONTH} (all statuses count, as the
 * capped month reads do). Callers run it inside {@link serializableWrite}, so two concurrent creates near the cap
 * conflict (P2034) and the loser re-counts instead of both inserting.
 * @param tx transaction client
 * @param month "YYYY-MM"
 * @param adding rows about to be created
 */
async function monthWouldOverflow(tx: Prisma.TransactionClient, month: string, adding: number): Promise<boolean> {
  const { start, end } = monthRange(month)
  const existing = await tx.venueUsage.count({ where: { date: { gte: start, lte: end } } })
  return existing + adding > MAX_ROWS_PER_MONTH
}

/** Result when a Serializable write keeps conflicting with concurrent bookings. */
const BUSY_ERROR = "Another change to the bookings was in progress. Please try again."

/**
 * Run a count-then-write booking body in a Serializable transaction (retried on conflict) so the monthly cap
 * cannot be overshot by concurrent requests.
 * @param fn transaction body
 */
function serializableWrite<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T | { error: string }> {
  return sharedSerializableWrite(fn, { error: BUSY_ERROR })
}

/** Refusal when date or times of a row the venue already knows about are edited. */
const VENUE_KNOWS_LOCK_ERROR =
  "The venue has already been asked about this date. To change it, cancel it (emailing the venue) and add a new booking."

/** Refusal when a booking request claimed the row while its date or times were being edited. */
const VENUE_CLAIMED_ERROR = "A booking request for this date was just sent to the venue, so its date and times can no longer be changed. Refresh the page."

const VENUE_KNOWS_CANCEL_ERROR =
  "The venue has already been asked about this date. Cancel it from the bookings list so you can email the venue."

/** Refusal when a move targets a full month. */
const MOVE_MONTH_FULL_ERROR = `That month already holds the maximum of ${MAX_ROWS_PER_MONTH} bookings. Choose another date.`

/**
 * Create a venue usage row. ADMIN/PASTOR/OFFICE_ADMIN (`canEdit`); feature must be enabled.
 * Clears the approval of the row's month (same transaction) when it was approved and unsent.
 * A CONFIRMED row added to a month whose invoice request was already sent (or is being sent) returns a warning.
 * Refuses when the month already holds {@link MAX_ROWS_PER_MONTH} rows.
 * @param input date, times, status, purpose and notes
 */
export async function createVenueUsage(input: VenueUsageInput): Promise<VenueMutationResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }

  const parsed = UsageSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const { date, ...rest } = parsed.data

  const userId = gate.actor
  const outcome = await serializableWrite(async (tx) => {
    if (await monthWouldOverflow(tx, date.slice(0, 7), 1)) return null
    const row = await tx.venueUsage.create({
      data: { ...rest, date: ymdToUtcDate(date), createdById: userId },
      select: { id: true },
    })
    const months = await clearApprovalTx(tx, [date.slice(0, 7)], userId)
    await logAuditTx(tx, userId, "VENUE_USAGE_CREATED", "VenueUsage", row.id, { date, status: rest.status })
    // Only a CONFIRMED row is invoiced (past dates default to CONFIRMED).
    return { months, warning: await sentMonthsWarning(tx, rest.status === "CONFIRMED" ? [date.slice(0, 7)] : []) }
  })
  if (!outcome) return { error: MONTH_FULL_ERROR }
  if ("error" in outcome) return outcome
  revalidatePath("/venue-usage")
  return mutationOk("Booking added", outcome.months, outcome.warning)
}

/**
 * Update a venue usage row (`canEdit`). A date move clears the approval of both the old and new month.
 * Once the venue knows a row (`venueNotifiedAt` or `bookingRequestedAt` set) its date and times are locked:
 * such an edit is refused ({@link VENUE_KNOWS_LOCK_ERROR}), with one exception: once the booking date has
 * passed (before today, Sydney time) the start and end times alone may be corrected to the hours actually used
 * (the date itself stays locked). Status, purpose and notes stay editable, except that cancelling such a row here
 * is refused ({@link VENUE_KNOWS_CANCEL_ERROR}): it must go through `setVenueUsageStatus`, which offers the
 * cancellation email.
 * A venue-known row keeps `venueNotifiedAt` and, except when reopened to REQUESTED, `bookingRequestedAt` (so its locks
 * stay in force and a later cancellation reaches the venue). Reopening clears `bookingRequestedAt` so the booking
 * request is sent to the venue again; `setVenueUsageStatus` only sets CONFIRMED/CANCELLED and never needs this.
 * When a change alters what a month's invoice counts (CONFIRMED rows: date, hours or status; old and new month both
 * checked, whether or not the venue knows the row) and that month's invoice request was already sent or is being
 * sent right now, the result carries a warning because the send is not redone.
 * A timing change to a row the venue did not yet know is written conditionally (still unclaimed); when a booking
 * request claimed it meanwhile the edit is refused ({@link VENUE_CLAIMED_ERROR}).
 * Moving the row into another month refuses when that month is already full ({@link MAX_ROWS_PER_MONTH}).
 * @param id VenueUsage id
 * @param input new field values
 */
export async function updateVenueUsage(id: number, input: VenueUsageInput): Promise<VenueMutationResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  if (!isValidPgId(id)) return { error: "Invalid booking" }
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }

  const parsed = UsageSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const { date, ...rest } = parsed.data

  const userId = gate.actor
  // Set once any attempt saw an unclaimed row with a timing edit: a retry after a P2034 conflict that then finds the
  // row venue-known was claimed meanwhile, so it must say so (not the generic "already asked" lock message).
  let sawUnclaimedTimingEdit = false
  // Read the row inside the transaction so the old month is the one actually being replaced.
  const outcome = await serializableWrite(async (tx) => {
    const existing = await tx.venueUsage.findUnique({ where: { id }, select: { id: true, date: true, startTime: true, endTime: true, status: true, venueNotifiedAt: true, bookingRequestedAt: true } })
    if (!existing) return { notFound: true } as const
    const oldYmd = utcDateToYmd(existing.date)
    const dateChanged = oldYmd !== date
    const timesChanged = existing.startTime !== rest.startTime || existing.endTime !== rest.endTime
    const timingChanged = dateChanged || timesChanged
    const venueKnows = existing.venueNotifiedAt !== null || existing.bookingRequestedAt !== null
    const pastDay = isPastDay(oldYmd, sydneyTodayYMD())
    // Past the day, a known row may have its hours corrected (date stays locked); the asked-on stamp is kept.
    const hoursCorrected = venueKnows && !dateChanged && timesChanged && pastDay
    if (timingChanged && !venueKnows) sawUnclaimedTimingEdit = true
    if (timingChanged && venueKnows && !hoursCorrected) return sawUnclaimedTimingEdit ? ({ claimed: true } as const) : ({ locked: true } as const)
    if (venueKnows && existing.status !== "CANCELLED" && rest.status === "CANCELLED") return { cancelViaList: true } as const
    if (monthOfDate(existing.date) !== date.slice(0, 7) && (await monthWouldOverflow(tx, date.slice(0, 7), 1))) {
      return { full: true } as const
    }
    const statusChanged = existing.status !== rest.status
    // Reopening a venue-known row (back to REQUESTED) clears its asked-on stamp so the booking request goes out again;
    // otherwise the asked-on stamp is kept (an hours correction must not clear it or relock the row).
    const reopened = statusChanged && rest.status === "REQUESTED"
    // A timing change on a row the venue did not know at read time is applied only while it is still unclaimed:
    // a booking request claiming it in between would otherwise email the old date or times.
    const guardUnclaimed = timingChanged && !venueKnows
    try {
      await tx.venueUsage.update({
        where: { id, ...(guardUnclaimed ? { bookingRequestedAt: null, venueNotifiedAt: null } : {}) },
        data: { ...rest, date: ymdToUtcDate(date), ...(reopened ? { bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null } : {}) },
        select: { id: true },
      })
    } catch (e) {
      if (isP2025(e)) {
        // Deleted since the read, or claimed by a booking request meanwhile: tell the editor which.
        const still = await tx.venueUsage.findUnique({ where: { id }, select: { id: true } })
        return still ? ({ claimed: true } as const) : ({ notFound: true } as const)
      }
      throw e
    }
    const oldMonth = monthOfDate(existing.date)
    const months = await clearApprovalTx(tx, [oldMonth, date.slice(0, 7)], userId)
    await logAuditTx(tx, userId, "VENUE_USAGE_UPDATED", "VenueUsage", id, {
      date, status: rest.status, ...(timesChanged
        ? { oldStartTime: existing.startTime, oldEndTime: existing.endTime, startTime: rest.startTime, endTime: rest.endTime }
        : {}),
    })
    // clearApprovalTx skips sent (SUCCESS) months. The invoice counts CONFIRMED rows only, so a changed row that is,
    // or was, CONFIRMED can make a sent or in-flight request stale (old month if it was CONFIRMED, new month if it now is).
    const staleMonths: string[] = []
    if (timingChanged || statusChanged) {
      if (existing.status === "CONFIRMED") staleMonths.push(oldMonth)
      if (rest.status === "CONFIRMED") staleMonths.push(date.slice(0, 7))
    }
    return { months, warning: await sentMonthsWarning(tx, staleMonths) }
  })
  if ("error" in outcome) return outcome
  if ("notFound" in outcome) return { error: "Booking not found" }
  if ("locked" in outcome) return { error: VENUE_KNOWS_LOCK_ERROR }
  if ("claimed" in outcome) return { error: VENUE_CLAIMED_ERROR }
  if ("cancelViaList" in outcome) return { error: VENUE_KNOWS_CANCEL_ERROR }
  if ("full" in outcome) return { error: MOVE_MONTH_FULL_ERROR }
  revalidatePath("/venue-usage")
  return mutationOk("Booking updated", outcome.months, outcome.warning)
}

/**
 * Delete a venue usage row (`canEdit`). Clears the approval of the row's month. A live row the venue already
 * knows about is refused: it must be cancelled from the list so the venue is emailed. Deleting a CONFIRMED row of
 * a month whose invoice request was already sent (or is being sent) returns a warning.
 * Runs Serializable (retried on conflict) so it cannot race an invoice send claim (AUD-4-29).
 * @param id VenueUsage id
 */
export async function deleteVenueUsage(id: number): Promise<VenueMutationResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  if (!isValidPgId(id)) return { error: "Invalid booking" }
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }

  const userId = gate.actor
  // Read the row inside the transaction so a concurrent move or delete cannot leave a stale month.
  const outcome = await serializableWrite(async (tx) => {
    const existing = await tx.venueUsage.findUnique({
      where: { id }, select: { id: true, date: true, status: true, venueNotifiedAt: true, bookingRequestedAt: true },
    })
    if (!existing) return null
    // A live row the venue knows about must be cancelled through the list, which emails the venue.
    const venueKnows = existing.venueNotifiedAt !== null || existing.bookingRequestedAt !== null
    if (venueKnows && existing.status !== "CANCELLED") return { cancelViaList: true } as const
    await tx.venueUsage.delete({ where: { id } })
    const month = monthOfDate(existing.date)
    const months = await clearApprovalTx(tx, [month], userId)
    await logAuditTx(tx, userId, "VENUE_USAGE_DELETED", "VenueUsage", id, { date: utcDateToYmd(existing.date) })
    return { months, warning: await sentMonthsWarning(tx, existing.status === "CONFIRMED" ? [month] : []) }
  })
  if (!outcome) return { error: "Booking not found" }
  if ("error" in outcome) return outcome
  if ("cancelViaList" in outcome) return { error: VENUE_KNOWS_CANCEL_ERROR }
  revalidatePath("/venue-usage")
  return mutationOk("Booking deleted", outcome.months, outcome.warning)
}

const AddAllSchema = z.object({
  month: z.string().refine(isValidMonth, "Invalid month"),
  startTime: z.string(),
  endTime: z.string(),
  purpose: emptyToNull(200),
})

/**
 * Add a booking for every Sunday of a month that has no non-cancelled booking yet (`canEdit`).
 * Each row gets {@link defaultStatusForDate}: REQUESTED for a later Sunday, CONFIRMED (used) for today or a past Sunday,
 * the same rule as adding one row by hand. Refuses (adds nothing) when the new rows would push the month past
 * {@link MAX_ROWS_PER_MONTH}. CONFIRMED rows count on an invoice, so adding any returns the sent-month warning.
 * @param input month "YYYY-MM", shared start/end time and optional public purpose
 */
export async function addAllSundays(input: { month: string; startTime: string; endTime: string; purpose?: string }): Promise<VenueMutationResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }
  const parsed = AddAllSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const { month, startTime, endTime, purpose } = parsed.data
  const timeError = validateTimeRange(startTime, endTime)
  if (timeError) return { error: timeError }

  const userId = gate.actor
  const sundays = sundaysInMonth(month)
  const today = sydneyTodayYMD()
  const outcome = await serializableWrite(async (tx) => {
    const existing = await tx.venueUsage.findMany({
      where: { date: { in: sundays.map(ymdToUtcDate) }, status: { not: "CANCELLED" } },
      select: { date: true },
      take: MAX_ROWS_PER_MONTH,
    })
    const taken = new Set(existing.map((e) => utcDateToYmd(e.date)))
    const free = sundays.filter((s) => !taken.has(s))
    if (free.length === 0) return { added: 0, used: 0, cleared: [] as string[], warning: undefined }
    if (await monthWouldOverflow(tx, month, free.length)) return null
    const rows = free.map((s) => ({ ymd: s, status: defaultStatusForDate(s, today) }))
    const used = rows.filter((r) => r.status === "CONFIRMED").length
    await tx.venueUsage.createMany({
      data: rows.map((r) => ({ date: ymdToUtcDate(r.ymd), startTime, endTime, status: r.status, purpose, createdById: userId })),
    })
    const months = await clearApprovalTx(tx, [month], userId)
    await logAuditTx(tx, userId, "VENUE_USAGE_BULK_ADDED", "VenueUsage", undefined, { month, added: free.length, skipped: sundays.length - free.length })
    return { added: free.length, used, cleared: months, warning: await sentMonthsWarning(tx, used > 0 ? [month] : []) }
  })
  if (!outcome) return { error: MONTH_FULL_ERROR }
  if ("error" in outcome) return outcome
  const { added, used, cleared, warning } = outcome
  revalidatePath("/venue-usage")
  if (added === 0) return { success: "Nothing to add: every Sunday already has a booking" }
  const skipped = sundays.length - added
  const split = used > 0 && used < added ? ` (${used} as used, ${added - used} as requested)` : ""
  const label = `Added ${added} ${added === 1 ? "Sunday" : "Sundays"}${split}${skipped ? ` (${skipped} skipped: already booked)` : ""}`
  return mutationOk(label, cleared, warning)
}

/**
 * Mark bookings CONFIRMED or CANCELLED in bulk (`canEdit`). Rows already in the target status are skipped.
 * Cancelling can also email the venue a cancellation notice (not undone if the email fails).
 * @param ids VenueUsage ids (1 to 200)
 * @param status target status
 * @param opts `emailVenue`: send the cancellation notice (CANCELLED only)
 */
export async function setVenueUsageStatus(
  ids: number[],
  status: "CONFIRMED" | "CANCELLED",
  opts: { emailVenue?: boolean } = {},
): Promise<VenueMutationResult> {
  // Demo guard first (server-action guard order), before any session lookup.
  const emailVenue = status === "CANCELLED" && !!opts?.emailVenue
  if (emailVenue) {
    const demo = assertNotDemo()
    if (demo) return demo
  }
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  // Allow-list: this bulk path must not write any other status (e.g. REQUESTED) or echo arbitrary text.
  if (status !== "CONFIRMED" && status !== "CANCELLED") return { error: "Invalid status" }
  if (!Array.isArray(ids) || ids.length === 0) return { error: "Select at least one booking" }
  if (ids.length > MAX_ROWS_PER_MONTH) return { error: "Too many bookings selected" }
  if (!ids.every(isValidPgId)) return { error: "Invalid booking" }
  const settings = await readVenueUsageSettings()
  if (!settings.enabled) return { error: "Venue usage is not enabled" }

  const userId = gate.actor
  const uniqueIds = Array.from(new Set(ids))
  const result = await serializableWrite(async (tx) => {
    const rows = await tx.venueUsage.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, date: true, startTime: true, endTime: true, status: true, venueNotifiedAt: true, bookingRequestedAt: true },
    })
    if (rows.length !== uniqueIds.length) return null
    const toChange = rows.filter((r) => r.status !== status)
    if (toChange.length === 0) return { changed: [] as typeof rows, cleared: [] as string[], warning: undefined as string | undefined }
    await tx.venueUsage.updateMany({ where: { id: { in: toChange.map((r) => r.id) } }, data: { status } })
    const months = await clearApprovalTx(tx, toChange.map((r) => monthOfDate(r.date)), userId)
    await logAuditManyTx(tx, toChange.map((r) => ({
      userId, action: "VENUE_USAGE_STATUS_CHANGED", resourceType: "VenueUsage", resourceId: r.id,
      metadata: { date: utcDateToYmd(r.date), from: r.status, to: status },
    })))
    // Rows entering or leaving CONFIRMED change what their month's invoice counts.
    const warning = await sentMonthsWarning(tx, toChange.filter((r) => r.status === "CONFIRMED" || status === "CONFIRMED").map((r) => monthOfDate(r.date)))
    return { changed: toChange, cleared: months, warning }
  })
  if (!result) return { error: "Booking not found" }
  if ("error" in result) return result
  const { changed, cleared, warning } = result
  revalidatePath("/venue-usage")
  if (changed.length === 0) return { error: "No bookings to change" }
  const noun = changed.length === 1 ? "date" : "dates"
  const base = mutationOk(`${status === "CANCELLED" ? "Cancelled" : "Confirmed"} ${changed.length} ${noun}`, cleared, warning) as Extract<VenueMutationResult, { success: string }>
  if (!emailVenue) return base
  // Only tell the venue about dates they knew: included in a sent booking request (ever), claimed by a request (fallback if the notified stamp failed), or previously confirmed.
  const known = changed.filter((r) => r.venueNotifiedAt !== null || r.bookingRequestedAt !== null || r.status === "CONFIRMED")
  if (known.length === 0) {
    return { ...base, success: `${base.success}. The venue was not emailed: none of these dates had been shared with them.` }
  }
  const mail = await emailCancellation(settings, known, userId)
  const warnings = [base.warning, mail.warning].filter(Boolean).join(" ")
  return { ...base, ...(warnings ? { warning: warnings } : {}) }
}

/**
 * Audit-log after the fact without ever throwing: the action's outcome is already decided.
 * Audit-only (email sent/failed, no paired mutation), so it stays on `logAudit`, not `logAuditTx`.
 * @param userId acting user id
 * @param action audit action name
 * @param count number of bookings concerned
 */
async function auditCancellationEmail(userId: number, action: string, count: number): Promise<void> {
  try {
    await logAudit(userId, action, "VenueUsage", undefined, { count })
  } catch (err) {
    logger.error(`Venue cancellation audit failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Send the cancellation notice to the venue; returns a `warning` on any failure (the cancellation itself already committed and stands).
 * Lookups, email build and send all sit inside one guard; audit logging has its own guard so it cannot change the outcome.
 * @param settings venue settings
 * @param rows the rows that were just cancelled
 * Deliberately does NOT count against the per-user `venue-mail` cap (ruling): a cancellation notice must always reach the
 * venue, and the cancel itself is already gated by role and the claim on the rows.
 * @param userId acting user id
 */
async function emailCancellation(settings: VenueUsageSettings, rows: VenueUsageLine[], userId: number): Promise<{ warning?: string }> {
  try {
    const [actor, church] = await Promise.all([loadActor(userId), getChurchSettings()])
    const { to, cc, replyTo } = bookingRecipients(settings, actor)
    if (!to) return { warning: "Could not email the venue: no contact email is set." }
    const mail = buildCancellationEmail({ churchName: church.name, venueName: settings.venueName, contactName: settings.contactName, cancelled: rows, senderName: actor.name })
    await sendVenueUsageRequestEmail({ to, cc: cc.length ? cc.join(", ") : undefined, replyTo: replyTo || undefined, ...mail })
  } catch {
    await auditCancellationEmail(userId, "VENUE_CANCELLATION_EMAIL_FAILED", rows.length)
    return { warning: "Could not email the venue. The dates are cancelled; let them know another way." }
  }
  await auditCancellationEmail(userId, "VENUE_CANCELLATION_EMAILED", rows.length)
  return {}
}

const OptionalEmail = z.union([z.literal(""), z.string().max(254, "Must be 254 characters or fewer").refine(isValidEmail, "Enter a valid email address")])

/**
 * Comma/semicolon/newline-separated address list, validated and normalised to "a@x.com, b@y.com".
 * @param label field name used in error messages, e.g. "Invoice CC"
 */
const ccListSchema = (label: string) =>
  z
    .string()
    .max(1000, `${label} list is too long`)
    .transform((v, ctx) => {
      const r = normaliseCcList(v, label)
      if (r.ok) return r.value
      ctx.addIssue({ code: "custom", message: r.error })
      return z.NEVER
    })
    .default("")

const SettingsSchema = z.object({
  enabled: z.string().optional().transform((v) => v === "on" || v === "true"),
  venueName: z.string().trim().max(200, "Venue name is too long"),
  contactName: z.string().trim().max(200, "Contact name is too long"),
  contactEmail: OptionalEmail,
  ccEmail: ccListSchema("Invoice CC"),
  replyToEmail: OptionalEmail,
  bookingCcEmails: ccListSchema("Booking CC"),
})

/**
 * Save the venue usage settings (one form). ADMIN only; blocked in demo mode.
 * Enabling requires a venue contact email. Both CC lists (invoice and booking) are
 * validated and stored normalised (comma-joined, de-duplicated, max 10). The prior enabled value is read FOR UPDATE
 * in the transaction so the calendar-token cleanup cannot race a concurrent save or link reset (#1226).
 */
export async function updateVenueUsageSettings(
  _prev: ActionResultWithSuccess,
  formData: FormData,
): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  const parsed = SettingsSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const v = parsed.data
  if (v.enabled && !v.contactEmail) return { error: "Enter the venue contact email to enable venue usage" }

  const entries: { key: (typeof VENUE_USAGE_SETTING_KEYS)[number]; value: string }[] = [
    { key: "venueUsage.enabled", value: v.enabled ? "true" : "false" },
    { key: "venueUsage.venueName", value: v.venueName },
    { key: "venueUsage.contactName", value: v.contactName },
    { key: "venueUsage.contactEmail", value: v.contactEmail },
    { key: "venueUsage.ccEmail", value: v.ccEmail },
    { key: "venueUsage.replyToEmail", value: v.replyToEmail },
    { key: "venueUsage.bookingCcEmails", value: v.bookingCcEmails },
  ]
  // One transaction: a failure part-way must not leave e.g. enabled=true with the old contact email (AUD-4-34).
  // The audit row commits in the same transaction (keys only: values hold email addresses).
  const saveFailed = await runAuditedWrite("updateVenueUsageSettings", () => prisma.$transaction(async (tx) => {
    // FOR UPDATE: serialises with a concurrent enable save and resetVenueCalendarLink, so the token cleanup below
    // is decided on the committed state and never deletes a link minted in between (#1226).
    // Known limit: when the enabled row does not exist yet (first-ever save), FOR UPDATE locks nothing, so two
    // concurrent first saves are not serialised here. Acceptable: with no row, wasEnabled is false and a link can
    // only be minted while the row reads "true" (resetVenueCalendarLink re-checks under its own lock), so the
    // worst case is a redundant token delete; both upserts converge on the same row. An advisory lock would
    // close it but adds a lock class for a state reachable once per install.
    const prior = await tx.$queryRaw<{ value: string }[]>`SELECT value FROM "AppSetting" WHERE key = 'venueUsage.enabled' FOR UPDATE` // nosemgrep: crm-no-raw-sql
    const wasEnabled = prior[0]?.value === "true"
    for (const e of entries) {
      await tx.appSetting.upsert({ where: { key: e.key }, create: e, update: { value: e.value } })
    }
    // #78: the public calendar link dies when the feature is switched off, and also on the off-to-on flip
    // (clears a link left by a site disabled before this rule existed), so turning it on never revives an old URL.
    if (!v.enabled || !wasEnabled) await tx.appSetting.deleteMany({ where: { key: VENUE_CALENDAR_TOKEN_KEY } })
    await logAuditGuardedTx(tx, gate.actor, "SETTING_UPDATED", "AppSetting", undefined, { keys: entries.map((e) => e.key) })
  }))
  if (saveFailed) return saveFailed
  revalidatePath("/settings")
  revalidatePath("/", "layout")
  return { success: "Venue usage settings saved" }
}

/**
 * Preview the invoice-request email for a month (`canEdit`; feature must be enabled).
 * @param month "YYYY-MM"
 */
export async function getVenueRequestPreview(month: string): Promise<VenueRequestPreview | { error: string }> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  if (!isValidMonth(month)) return { error: "Invalid month" }
  const p = await prepareInvoiceRequest(month, await loadActor(gate.actor))
  if (!p.settings.enabled) return { error: "Venue usage is not enabled" }

  let blockedReason: string | null = null
  if (!p.to) blockedReason = "Set the venue contact email in Settings first"
  else if (p.rows.length === 0) blockedReason = "No confirmed bookings in this month"
  const isCurrentMonth = month === sydneyTodayYMD().slice(0, 7)
  return {
    month,
    subject: p.subject,
    text: p.text,
    to: p.to,
    cc: p.cc.join(", "),
    replyTo: p.replyTo,
    rowCount: p.rows.length,
    totalHours: totalHours(p.rows),
    blockedReason,
    // A send the mail server accepted but whose record was lost reads as Sent, so the panel offers "Send again" (confirm) not a plain send.
    last: p.last
      ? { status: p.last.sentUnrecordedAt && p.last.status !== SendOutcome.SUCCESS ? SendOutcome.SUCCESS : p.last.status, sentAt: p.last.sentAt?.toISOString() ?? null, errorMessage: p.last.errorMessage }
      : null,
    isCurrentMonth,
    autoSendLabel: autoSendLabel(month),
    approval: p.last?.approvedAt ? { approvedAt: p.last.approvedAt.toISOString(), approvedBy: p.last.approvedByName } : null,
    canApprove: isCurrentMonth && p.completeness.complete && !!p.to && p.last?.status !== SendOutcome.SUCCESS && !p.last?.sentUnrecordedAt,
    warnings: describeIncomplete(p.completeness),
    autoSent: p.last?.autoSent ?? false,
    autoSendMissed: autoSendMissed(month, !!p.last?.approvedAt, p.last?.status === SendOutcome.SUCCESS || !!p.last?.sentUnrecordedAt, new Date()),
  }
}

/**
 * Email the venue contact asking for the month's invoice (`canEdit`). Always
 * records the attempt in `VenueUsageRequest` (also on failure). Refuses when the
 * feature is off, no contact email is set, or the month has no CONFIRMED rows;
 * a month already sent successfully needs `resend: true`, and a send is refused while another send of the same
 * month is in flight. When the month's CONFIRMED rows changed while the email was going out, the success message
 * says so (the venue may have the earlier hours).
 * @param month "YYYY-MM"
 * @param resend explicit confirmation to send again after a prior SUCCESS
 */
export async function sendVenueUsageRequest(month: string, resend = false): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  if (!isValidMonth(month)) return { error: "Invalid month" }

  const userId = gate.actor
  const p = await prepareInvoiceRequest(month, await loadActor(userId))
  if (!p.settings.enabled) return { error: "Venue usage is not enabled" }
  if (!p.to) return { error: "Set the venue contact email in Settings first" }
  if (p.rows.length === 0) return { error: "No confirmed bookings in this month" }
  if ((p.last?.status === SendOutcome.SUCCESS || p.last?.sentUnrecordedAt) && !resend) {
    return { error: "A request for this month was already sent. Confirm to send it again." }
  }
  // Per-user throttle on outbound venue mail (stops an accidental burst of resends). Charged only once the send claim is
  // held (beforeSend), so BUSY/stale/no-op exits never burn allowance.
  let mailWindow: Date | null = null
  const { status, errorMessage, recorded, stale } = await deliverInvoiceRequest(p, {
    month, userId, autoSent: false, resend,
    beforeSend: async () => {
      const charge = await dbRateLimitCharge(`venue-mail:${userId}`, VENUE_MAIL_USER_LIMIT, VENUE_MAIL_USER_WINDOW_MS)
      mailWindow = charge.windowResetAt
      return charge.allowed ? null : VENUE_MAIL_THROTTLED_MSG
    },
    // Transport not configured: nothing was sent, so the charged venue-mail slot goes back (fenced on the charged window).
    onNotSent: () => dbRateLimitRefund(`venue-mail:${userId}`, mailWindow),
  })
  revalidatePath("/venue-usage")
  // Refused before sending (another send in flight or just done, or the bookings changed): nothing was sent (#528).
  if (status === "BUSY") return { error: errorMessage ?? "Nothing was sent; try again." }
  if (status === SendOutcome.FAILED) return { error: "Could not send the email. Check email settings and try again." }
  // The invoice has been requested by hand: a pending automatic-send approval is now moot. The email has
  // already gone, so a failure here must not surface as an error (the user would send again).
  try {
    // AUD-4-37: the cleared approval is audited like every other clearing path, in the same transaction as the clear.
    await prisma.$transaction(async (tx) => {
      // #1099: select the ids first so each audit row names its resource (cf. clearApprovalTx).
      const approved = await tx.venueUsageRequest.findMany({ where: { month, approvedAt: { not: null } }, select: { id: true } })
      const cleared = await tx.venueUsageRequest.updateMany({ where: { id: { in: approved.map((a) => a.id) } }, data: { approvedAt: null, approvedById: null } })
      if (cleared.count > 0) {
        for (const { id } of approved) await logAuditGuardedTx(tx, userId, "VENUE_APPROVAL_CLEARED", "VenueUsageRequest", id, { month, reason: "sent manually" })
      }
    })
  } catch (e) {
    logger.error("[venueUsage] could not clear approval after manual send", { month, error: e instanceof Error ? e.message : String(e) })
  }
  const staleNote = "the bookings changed while it was sending, so the venue may have the earlier hours."
  if (!recorded) {
    return {
      success: `Invoice request sent, but it could not be recorded. Do not send it again; check the venue's inbox before retrying.${stale ? ` Also, ${staleNote}` : ""}`,
    }
  }
  if (stale) {
    return { success: `Invoice request sent, but ${staleNote} Check the month and use "Send again" if needed.` }
  }
  return { success: "Invoice request sent" }
}
