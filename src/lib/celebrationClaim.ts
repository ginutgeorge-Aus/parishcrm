import { prisma } from "@/lib/prisma"
import { DeliveryStatus } from "@/lib/generated/prisma/enums"
import { isP2002 } from "@/lib/validation"
import { logger } from "@/lib/logger"
import { calendarDateInYear } from "@/lib/observedDate"

// Recipients audited per-Person under these actions; mirrors the AuditLog
// action names (see security.md) so the two stay obviously paired.
export const BIRTHDAY_ACTION = "BIRTHDAY_EMAIL_SENT" as const
export const ANNIVERSARY_ACTION = "ANNIVERSARY_EMAIL_SENT" as const
export type CelebrationAction = typeof BIRTHDAY_ACTION | typeof ANNIVERSARY_ACTION

// Lease for an in-flight PENDING claim. If an invocation wins a claim then dies
// before resolving it (crash/restart between the create and the send/resolve), we
// cannot tell whether the mail went out. AUD-5-51: a stale PENDING row is therefore
// resolved to terminal UNKNOWN (never resent) rather than reclaimed; a possibly
// missed greeting is preferred to a duplicate. Only FAILED slots are reclaimable.
// The row's @updatedAt is the lease clock (Prisma stamps it on create and on every
// update, and nothing writes the row between claim and resolve). 10 min is longer
// than a realistic send loop, so a live claim is never marked abandoned.
const CELEBRATION_LEASE_MS = 10 * 60 * 1000

/**
 * Slot day (Sydney `YYYY-MM-DD`) for an occasion `daysUntil` days after `today`. Bulk "send greetings" sends
 * claim the occasion's own day, not the day the button was pressed, so the daily sweep on that day finds the
 * slot SENT and does not email again (AUD-5-48). `today` is a UTC-midnight calendar instant (sydneyToday()).
 * @param daysUntil - Whole days from `today` to the occasion (0 = today).
 * @param today - Sydney calendar day anchored at UTC midnight.
 * @returns The occasion's slot day.
 */
export function occasionSendDate(daysUntil: number, today: Date): string {
  return new Date(today.getTime() + daysUntil * 86_400_000).toISOString().slice(0, 10)
}

/**
 * Whole days from `today` to the next (today-or-later) occurrence of a recurring date's month/day, using the
 * same calendar rules as upcomingBirthdays/upcomingAnniversaries (29 Feb handled by calendarDateInYear).
 * @param date - The birth or marriage date (UTC-midnight calendar date).
 * @param today - Sydney calendar day anchored at UTC midnight (sydneyToday()).
 * @returns Days until the next occurrence (0 = today).
 */
export function daysUntilNextOccurrence(date: Date, today: Date): number {
  const start = new Date(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  let next = calendarDateInYear(start.getFullYear(), date.getUTCMonth(), date.getUTCDate())
  if (next < start) next = calendarDateInYear(start.getFullYear() + 1, date.getUTCMonth(), date.getUTCDate())
  return Math.round((next.getTime() - start.getTime()) / 86_400_000)
}

/**
 * Atomic delivery reservation for a celebration email. Overlapping
 * invocations — the daily cron sweep running twice, or a manual send racing
 * the cron — used to read an in-memory "already sent today" set before
 * sending: a pure read-then-write race that let both through. This makes the
 * DB row insert itself the atomic decision point: call BEFORE sending, and
 * only proceed to send if this call returns true.
 *
 * Returns true if the caller won the claim (created a fresh PENDING row, or
 * reclaimed a previously FAILED attempt) and should send. Returns false if
 * another invocation actively holds (fresh PENDING, in flight) or has resolved
 * (SENT / UNKNOWN) this slot, or the slot was PENDING past its lease (marked
 * UNKNOWN here, see CELEBRATION_LEASE_MS) — the caller must not send.
 */
export async function claimCelebrationSend(
  personId: number,
  action: CelebrationAction,
  sendDate: string
): Promise<boolean> {
  try {
    await prisma.celebrationSend.create({ data: { personId, action, sendDate, status: DeliveryStatus.PENDING } })
    return true
  } catch (e) {
    if (!isP2002(e)) throw e
    // A slot already exists. First close out an abandoned claim: a PENDING row past its lease may or may
    // not have been delivered, so mark it UNKNOWN (terminal, logged) instead of resending (AUD-5-51).
    // The updateMany WHERE is the atomic decision point; a fresh PENDING never matches.
    const staleBefore = new Date(Date.now() - CELEBRATION_LEASE_MS)
    const abandoned = await prisma.celebrationSend.updateMany({
      where: { personId, action, sendDate, status: DeliveryStatus.PENDING, updatedAt: { lt: staleBefore } },
      data: { status: DeliveryStatus.UNKNOWN },
    })
    if (abandoned.count > 0) {
      logger.error(`[celebration] ${action} claim was abandoned mid-send — marked UNKNOWN, not resent (see CelebrationSend rows with status UNKNOWN)`)
      return false
    }
    // Reclaim only a previously FAILED attempt (nothing was delivered). Two racing reclaimers can't both
    // win: the first flips the row, so the second's WHERE no longer matches (count 0).
    const reclaimed = await prisma.celebrationSend.updateMany({
      where: { personId, action, sendDate, status: DeliveryStatus.FAILED },
      data: { status: DeliveryStatus.PENDING },
    })
    return reclaimed.count > 0
  }
}

/**
 * Resolve a claimed reservation to its final delivery outcome.
 * - "SENT": delivered and recorded.
 * - "FAILED": send definitely failed before delivery — retryable (the reclaim
 *   WHERE above matches it, so a later run may take over).
 * - "UNKNOWN": terminal, non-retryable. Used when the mail may already have
 *   gone out but we can't confirm the reservation is durably SENT — an
 *   ambiguous post-submission SMTP error, or a confirmed delivery whose SENT
 *   write failed. Deliberately absent from the reclaim WHERE, so no later
 *   invocation can resend; surfaced in logs for operator review instead.
 */
export async function resolveCelebrationSend(
  personId: number,
  action: CelebrationAction,
  sendDate: string,
  status: Exclude<DeliveryStatus, typeof DeliveryStatus.PENDING>
): Promise<void> {
  await prisma.celebrationSend.update({
    where: { personId_action_sendDate: { personId, action, sendDate } },
    data: { status },
  })
}

/**
 * After a lost claim: is that slot still unresolved — PENDING (another
 * invocation is sending right now) or FAILED (it just failed, after our reclaim
 * attempt)? Only SENT / UNKNOWN are final. The in-app scheduler must not treat a
 * day with unresolved slots as done, or a failed or abandoned send is never retried.
 */
export async function isCelebrationUnresolved(
  personId: number,
  action: CelebrationAction,
  sendDate: string
): Promise<boolean> {
  const row = await prisma.celebrationSend.findUnique({
    where: { personId_action_sendDate: { personId, action, sendDate } },
    select: { status: true },
  })
  return row?.status === DeliveryStatus.PENDING || row?.status === DeliveryStatus.FAILED
}

/**
 * Does a held or (possibly) delivered slot — PENDING, SENT or UNKNOWN — exist for this person on `sendDate`?
 * The catch-up pass (AUD-6-09) checks today's slot before resending yesterday's missed email, so a manual
 * send made earlier today is not repeated. FAILED does not count: nothing was delivered.
 * @param personId - Recipient person id.
 * @param action - Celebration kind.
 * @param sendDate - Sydney `YYYY-MM-DD` slot day.
 * @returns True when the slot is held or resolved as (possibly) delivered.
 */
export async function hasLiveCelebrationSlot(
  personId: number,
  action: CelebrationAction,
  sendDate: string
): Promise<boolean> {
  const row = await prisma.celebrationSend.findUnique({
    where: { personId_action_sendDate: { personId, action, sendDate } },
    select: { status: true },
  })
  return !!row && row.status !== DeliveryStatus.FAILED
}
