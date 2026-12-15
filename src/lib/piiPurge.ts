// Shared PII retention purges (AUD-6-17). Used by the monthly in-app scheduler job and by the
// scripts/purge-*.ts ops scripts, so both apply the exact same rules. Relative imports only and the
// Prisma client is passed in: the scripts run under tsx with their own client, outside Next.
import { Prisma, type PrismaClient } from "./generated/prisma/client"
import {
  retentionCutoff,
  anonymisedRegistrationData,
  anonymisedAttendeeData,
  anonymisedWaitlistData,
  anonymisedCheckoutSessionData,
} from "./registrationRetention"
import { membershipRetentionCutoff, anonymisedMembershipApplicationData } from "./membershipRetention"
import { sundaySchoolRegistrationCutoff, anonymisedSundaySchoolRegistrationData } from "./sundaySchoolRegistrationRetention"
import { venueTextRetentionCutoff } from "./venueRetention"

export type PurgeOptions = {
  /** Reference instant for the retention cutoff and the `anonymizedAt` stamp. */
  now: Date
  /** False = dry run: count what would change, write nothing. */
  apply: boolean
  /** Page size for the id-cursor walk. */
  batchSize?: number
  /** Called before every write; throws to stop the walk (the scheduler job's lease check). */
  beforeWrite?: () => void
}

export type RegistrationPurgeResult = {
  pastEvents: number
  registrations: number
  attendees: number
  orphanReminders: number
  waitlist: number
  checkouts: number
}

const DEFAULT_BATCH = 100

/**
 * Event filter for "ended before the retention cutoff". Used for the initial snapshot AND as a relation
 * fence on every write, so an event whose dates are edited (moved to the future) mid-walk is skipped
 * instead of having its registrations scrubbed from a stale id snapshot.
 * @param cutoff - Retention cutoff instant.
 * @returns Prisma `EventWhereInput`.
 */
function pastEventWhere(cutoff: Date) {
  return {
    OR: [
      { endDate: { not: null, lt: cutoff } },
      { endDate: null, date: { not: null, lt: cutoff } },
    ],
  }
}

/**
 * Write fence for one row: its event is still past retention, OR its event is undated (AUD-4-06) and the row
 * itself is past retention by createdAt. Not yet anonymised. For registrations, an undated event's PENDING
 * (unpaid) row is never in scope: retention starts once it is paid or cancelled, because the
 * event is still running and the registrant may yet pay (#1099).
 * @param cutoff - Retention cutoff instant.
 * @param skipPendingUndated - True for the Registration model (the only one with `paymentStatus`).
 * @returns Prisma where fragment shared by registration, waitlist and checkout-session models.
 */
function stillPastRetention(cutoff: Date, skipPendingUndated = false) {
  return {
    anonymizedAt: null,
    OR: [
      { event: pastEventWhere(cutoff) },
      {
        event: { endDate: null, date: null },
        createdAt: { lt: cutoff },
        ...(skipPendingUndated ? { paymentStatus: { not: "PENDING" as const } } : {}),
      },
    ],
  }
}

/**
 * Walks `fetchPage` by an ascending id cursor and calls `onRow` for each id. Paging by id (not by
 * re-querying `anonymizedAt: null`) keeps the walk identical in dry run and apply: in a dry run nothing
 * is written, so a WHERE on the marker alone would return the same first page forever.
 * @param fetchPage - Returns the next page of rows with id greater than the cursor.
 * @param onRow - Called once per row, in id order.
 * @returns Number of rows visited.
 */
async function walkById(
  fetchPage: (afterId: number) => Promise<{ id: number }[]>,
  onRow: (id: number) => Promise<void>,
): Promise<number> {
  let afterId = 0
  let seen = 0
  while (true) {
    const rows = await fetchPage(afterId)
    if (rows.length === 0) return seen
    for (const row of rows) {
      afterId = row.id
      seen++
      await onRow(row.id)
    }
  }
}

/**
 * Registration PII retention purge. Scrubs registrant/attendee PII on registrations for events that ended
 * more than RETENTION_MONTHS ago, keeping the financial aggregates (item quantity/unitPrice, total, payment
 * status, createdAt). Also scrubs the same events' Waitlist rows and CheckoutSession payloads, and deletes
 * the reminder rows (encrypted recipient) of anonymised registrations (AUD-4-07). Idempotent: each table's
 * `anonymizedAt` marks a scrubbed row and is excluded from the query.
 * @param db - Prisma client (the app singleton or a script's own client).
 * @param opts - Reference time, dry run vs apply, page size.
 * @returns Counts of rows anonymised (or that would be, in a dry run).
 */
export async function purgeRegistrationPii(db: PrismaClient, opts: PurgeOptions): Promise<RegistrationPurgeResult> {
  const { now, apply } = opts
  const check = opts.beforeWrite ?? (() => {})
  const take = opts.batchSize ?? DEFAULT_BATCH
  const cutoff = retentionCutoff(now)

  // endDate wins when set (multi-day/recurring), else the one-off date. Events with neither are never purged.
  const pastEvents = await db.event.findMany({ where: pastEventWhere(cutoff), select: { id: true } })
  const eventIds = pastEvents.map((e) => e.id)
  // AUD-4-06: events with neither date (recurring) have no anchor, so their rows are aged from their own
  // createdAt instead; otherwise they would never be anonymised.
  const undated = await db.event.findMany({ where: { endDate: null, date: null }, select: { id: true } })
  const undatedIds = undated.map((e) => e.id)
  /**
   * Where fragment: row belongs to a past-retention event, or to an undated event and is itself past retention.
   * @param skipPendingUndated - Registration model only: leave PENDING rows of undated events alone.
   */
  const inScope = (skipPendingUndated = false) => ({
    OR: [
      { eventId: { in: eventIds } },
      {
        eventId: { in: undatedIds },
        createdAt: { lt: cutoff },
        // #1099: an undated event's unpaid registration is kept (with its reminder rows) until it resolves.
        ...(skipPendingUndated ? { paymentStatus: { not: "PENDING" as const } } : {}),
      },
    ],
  })
  const result: RegistrationPurgeResult = { pastEvents: eventIds.length, registrations: 0, attendees: 0, orphanReminders: 0, waitlist: 0, checkouts: 0 }
  if (eventIds.length === 0 && undatedIds.length === 0) return result

  const page = { orderBy: { id: "asc" as const }, take, select: { id: true } }

  result.registrations = await walkById(
    (afterId) => db.registration.findMany({ where: { id: { gt: afterId }, ...inScope(true), anonymizedAt: null }, ...page }),
    async (id) => {
      result.attendees += await db.attendee.count({ where: { registrationItem: { registrationId: id } } })
      if (!apply) return
      check()
      // Json columns (customAnswers / answers) must be cleared with Prisma.DbNull, not a literal null.
      // Interactive transaction: the registration write is fenced on the event STILL being past retention
      // (and the row not yet anonymised); 0 rows = event re-dated or row already done, so nothing else is touched.
      await db.$transaction(async (tx) => {
        const fenced = await tx.registration.updateMany({
          where: { id, ...stillPastRetention(cutoff, true) },
          data: { ...anonymisedRegistrationData(now), customAnswers: Prisma.DbNull },
        })
        if (fenced.count === 0) return
        // AUD-4-07: the encrypted "reminder sent to" address outlives the anonymised registration otherwise.
        await tx.paymentReminderSend.deleteMany({ where: { registrationId: id } })
        await tx.attendee.updateMany({
          where: { registrationItem: { registrationId: id } },
          data: { ...anonymisedAttendeeData(), answers: Prisma.DbNull },
        })
      })
    },
  )

  // AUD-4-07 cleanup: earlier purge runs anonymised registrations but left their reminder rows.
  const orphanWhere = { registration: { anonymizedAt: { not: null } } }
  result.orphanReminders = await db.paymentReminderSend.count({ where: orphanWhere })
  if (apply && result.orphanReminders > 0) {
    check()
    await db.paymentReminderSend.deleteMany({ where: orphanWhere })
  }

  result.waitlist = await walkById(
    (afterId) => db.waitlist.findMany({ where: { id: { gt: afterId }, ...inScope(), anonymizedAt: null }, ...page }),
    async (id) => {
      if (!apply) return
      check()
      await db.waitlist.updateMany({ where: { id, ...stillPastRetention(cutoff) }, data: anonymisedWaitlistData(now) })
    },
  )

  result.checkouts = await walkById(
    (afterId) => db.checkoutSession.findMany({ where: { id: { gt: afterId }, ...inScope(), anonymizedAt: null }, ...page }),
    async (id) => {
      if (!apply) return
      check()
      await db.checkoutSession.updateMany({ where: { id, ...stillPastRetention(cutoff) }, data: anonymisedCheckoutSessionData(now) })
    },
  )

  return result
}

/**
 * MembershipApplication PII retention purge. Scrubs payload, signature, email/mobile (+ blind indexes) and
 * applicant name of DECIDED (APPROVED/REJECTED) applications reviewed more than MEMBERSHIP_RETENTION_MONTHS
 * ago. PENDING applications are never touched; the decision metadata is kept for the audit trail.
 * Idempotent via `anonymizedAt`.
 * @param db - Prisma client (the app singleton or a script's own client).
 * @param opts - Reference time, dry run vs apply, page size.
 * @returns Count of applications anonymised (or that would be, in a dry run).
 */
export async function purgeMembershipApplicationPii(db: PrismaClient, opts: PurgeOptions): Promise<{ applications: number }> {
  const { now, apply } = opts
  const cutoff = membershipRetentionCutoff(now)
  const applications = await walkById(
    (afterId) => db.membershipApplication.findMany({
      where: { id: { gt: afterId }, anonymizedAt: null, status: { in: ["APPROVED", "REJECTED"] }, reviewedAt: { not: null, lt: cutoff } },
      orderBy: { id: "asc" },
      take: opts.batchSize ?? DEFAULT_BATCH,
      select: { id: true },
    }),
    async (id) => {
      if (!apply) return
      opts.beforeWrite?.()
      // payload is a NOT NULL Json column holding an encrypted string scalar, so DbNull (SQL NULL) is
      // invalid here: clear it to the empty-string JSON scalar, as CheckoutSession.payload does.
      await db.membershipApplication.update({ where: { id }, data: { ...anonymisedMembershipApplicationData(now), payload: "" } })
    },
  )
  return { applications }
}

/**
 * SundaySchoolRegistration PII retention purge. Scrubs payload (children's DOB, health notes, emergency contact),
 * parent email/mobile (+ blind indexes), parent name and review note of DECIDED registrations reviewed, and of PENDING ones submitted, more than
 * SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS ago. Idempotent via `anonymizedAt`.
 * @param db - Prisma client (the app singleton or a script's own client).
 * @param opts - Reference time, dry run vs apply, page size.
 * @returns Count of registrations anonymised (or that would be, in a dry run).
 */
export async function purgeSundaySchoolRegistrationPii(db: PrismaClient, opts: PurgeOptions): Promise<{ registrations: number }> {
  const { now, apply } = opts
  const cutoff = sundaySchoolRegistrationCutoff(now)
  const registrations = await walkById(
    (afterId) => db.sundaySchoolRegistration.findMany({
      where: {
        id: { gt: afterId },
        anonymizedAt: null,
        OR: [
          { status: { in: ["APPROVED", "REJECTED"] }, reviewedAt: { not: null, lt: cutoff } },
          // Never-reviewed requests hold minors' PII too (and cannot be rejected while the feature is off).
          { status: "PENDING", createdAt: { lt: cutoff } },
        ],
      },
      orderBy: { id: "asc" },
      take: opts.batchSize ?? DEFAULT_BATCH,
      select: { id: true },
    }),
    async (id) => {
      if (!apply) return
      opts.beforeWrite?.()
      await db.sundaySchoolRegistration.update({ where: { id }, data: { ...anonymisedSundaySchoolRegistrationData(now), payload: "" } })
    },
  )
  return { registrations }
}

/**
 * VenueUsage free-text retention purge (AUD-4-35). Blanks `purpose` and `notes` on bookings whose date is
 * more than VENUE_TEXT_RETENTION_MONTHS in the past. Dates, times, status and invoice markers stay (the
 * monthly invoice history needs them). Idempotent: rows already blank are not matched. One updateMany (small
 * table, no batching); it bumps `updatedAt`, which only matters for months older than the retention window.
 * @param db - Prisma client (the app singleton or a script's own client).
 * @param opts - Reference time, dry run vs apply, lease check.
 * @returns Count of bookings blanked (or that would be, in a dry run).
 */
export async function purgeVenueUsageText(db: PrismaClient, opts: PurgeOptions): Promise<{ rows: number }> {
  const where = { date: { lt: venueTextRetentionCutoff(opts.now) }, OR: [{ purpose: { not: null } }, { notes: { not: null } }] }
  if (!opts.apply) return { rows: await db.venueUsage.count({ where }) }
  opts.beforeWrite?.()
  const { count } = await db.venueUsage.updateMany({ where, data: { purpose: null, notes: null } })
  return { rows: count }
}

/**
 * Monthly in-app retention job (AUD-6-17): runs all three purges for real, so a self-hoster with no external
 * workflow still purges. Each purge is independent; the first failure is rethrown after all have run, so
 * the scheduler retries. The scheduler wraps this in a once-per-month lease (piiPurgeJob.ts) and passes its
 * lease check as `beforeWrite`.
 * @param db - Prisma client.
 * @param now - Reference instant.
 * @param beforeWrite - Optional check run before every write; throws to stop.
 * @returns Counts per purge.
 */
export async function runPiiPurgeJob(db: PrismaClient, now: Date = new Date(), beforeWrite?: () => void): Promise<PiiPurgeResult> {
  const result: PiiPurgeResult = { registrations: null, membershipApplications: null, sundaySchoolRegistrations: null, venueUsage: null }
  let failure: unknown = null
  try { result.registrations = await purgeRegistrationPii(db, { now, apply: true, beforeWrite }) } catch (e) { failure = e }
  try { result.membershipApplications = await purgeMembershipApplicationPii(db, { now, apply: true, beforeWrite }) } catch (e) { failure ??= e }
  try { result.sundaySchoolRegistrations = await purgeSundaySchoolRegistrationPii(db, { now, apply: true, beforeWrite }) } catch (e) { failure ??= e }
  try { result.venueUsage = await purgeVenueUsageText(db, { now, apply: true, beforeWrite }) } catch (e) { failure ??= e }
  if (failure) throw failure
  return result
}

/** Counts from one monthly job run; null only for a purge that did not run (month already done). */
export type PiiPurgeResult = {
  registrations: RegistrationPurgeResult | null
  membershipApplications: { applications: number } | null
  sundaySchoolRegistrations: { registrations: number } | null
  venueUsage: { rows: number } | null
}
