import { prisma } from "@/lib/prisma"
import { safeDecrypt } from "@/lib/crypto"
import { sendEventReminderEmail } from "@/lib/email"
import { isReminderDue } from "@/lib/eventReminders"
import { bearerOk } from "@/lib/cronAuth"
import { getChurchSettings } from "@/lib/churchSettings"
import { APP_TIMEZONE, APP_LOCALE } from "@/lib/appConfig"
import type { Organizer } from "@/lib/eventOrganizers"

// Bound how many reminder emails go out concurrently per event — fine
// at current volume sent one-at-a-time, but a concurrency cap keeps a
// larger-than-usual registration list from serializing hundreds of SMTP round
// trips.
const SEND_CHUNK_SIZE = 10

// Lease duration for the claim marker. A crash/timeout/unhandled
// exception mid-send-loop must not permanently mark an event "reminded" with
// some registrants never emailed — the durable reminderSentAt marker is only
// ever set AFTER delivery work completes. reminderClaimedAt is the
// recoverable lease taken before sending; a later sweep may reclaim it once
// it goes stale. The lease is renewed before every send chunk, so it
// only has to outlast one chunk's SMTP retry budget. The workflow's half-hourly
// recovery runs (22:30–00:00 UTC) reclaim a crashed run's stale lease the same
// morning.
const REMINDER_LEASE_MS = 10 * 60 * 1000

// Failed sends tolerated per registration (#1029). Once a person reaches this, sweeps skip them and the event
// can close, so one permanently bad address does not retry (and log) every sweep until the event date.
export const REMINDER_MAX_FAILURES = 3

/**
 * Stamp the registrations whose reminder was just delivered, so no later sweep emails them again (AUD-6-07).
 * Retries a transient write failure (3 attempts, like the event-level marker); if it still fails it logs
 * instead of throwing, so one blip cannot abort the sweep (a stale-lease resend may then duplicate that chunk).
 * @param ids - Registration ids whose send succeeded.
 * @param now - Sweep time, stored as the sent timestamp.
 * @param eventId - Event id, for the log line.
 */
async function markRegistrationsReminded(ids: number[], now: Date, eventId: number): Promise<void> {
  if (ids.length === 0) return
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await prisma.registration.updateMany({ where: { id: { in: ids } }, data: { reminderSentAt: now } })
      return
    } catch (err) {
      if (attempt === 3) {
        console.error(
          `[reminderSweep] event ${eventId}: delivered ${ids.length} reminder(s) but failed to persist per-registration markers after ${attempt} attempts — a stale-lease resend may duplicate them; ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }
}

/**
 * Record a failed reminder send for each registration (#1029). Best-effort: a write error is logged, not thrown,
 * so one blip cannot abort the sweep (the worst case is one extra retry for that person).
 * @param ids - Registration ids whose send failed.
 * @param eventId - Event id, for the log line.
 */
async function markRegistrationsFailed(ids: number[], eventId: number): Promise<void> {
  if (ids.length === 0) return
  try {
    await prisma.registration.updateMany({ where: { id: { in: ids } }, data: { reminderFailures: { increment: 1 } } })
  } catch (err) {
    console.error(`[reminderSweep] event ${eventId}: failed to persist ${ids.length} reminder failure count(s); ${err instanceof Error ? err.message : String(err)}`)
  }
}

// Cron sweep core. Kept out of the route module so unit tests don't import
// next/server (which references the jsdom-absent Request global at load), and
// separate from the pure isReminderDue helper so its DB/email deps don't leak
// into that helper's tests.
export async function sendDueReminders(
  authorization: string | null,
  now: Date
): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    // Loud, not silent: an unset secret means reminder emails are never sent.
    // Surface it to App Insights (console.error) and fail the cron run (503) so
    // the misconfiguration is visible rather than a green no-op — matching the
    // sibling sweep-checkouts route. This is the 2026-08-02 incident class
    // ( reminders silently unsent for weeks).
    console.error("[reminderSweep] CRON_SECRET unset — event reminder sweep is DISABLED")
    return { status: 503, body: { error: "CRON_SECRET unset — reminders disabled" } }
  }
  if (!bearerOk(authorization, secret)) return { status: 401, body: { error: "Unauthorized" } }
  return { status: 200, body: await runReminderSweep(now) }
}

/**
 * Auth-free reminder sweep, called by the cron route (after auth) and the in-app scheduler.
 *
 * Reminders are tracked per person: each delivered email stamps `Registration.reminderSentAt`, and a sweep only
 * selects registrations without a stamp. A resend after a stale lease or a partial failure therefore reaches
 * only people not yet emailed. `Event.reminderSentAt` is set once every selected registration was delivered.
 * Note: rescheduling or clearing `Event.reminderSentAt` does NOT clear the per-registration stamps, so already
 * stamped people are not re-reminded. An event nobody has registered for yet is skipped, not marked, so people who
 * register later in the window are still reminded; once the event is marked, later registrants get no automatic
 * reminder (AUD-4-10, documented in event-reminders.md).
 * @param now - Sweep time; also the stored sent timestamp.
 * @returns Counts of events fully reminded, emails sent and emails failed this run.
 */
export async function runReminderSweep(
  now: Date
): Promise<{ eventsReminded: number; emailsSent: number; emailsFailed: number }> {

  // Cheap SQL pre-filter; the lead-window bound is applied by isReminderDue.
  const candidates = await prisma.event.findMany({
    where: {
      isPublished: true,
      kind: "one_off",
      date: { gte: now },
      reminderDaysBefore: { not: null },
      reminderSentAt: null,
    },
    include: {
      registrations: {
        // Only people not yet emailed (AUD-6-07) and still under the failure cap (#1029): a stale-lease resend or a retry skips the rest.
        where: { paymentStatus: { not: "CANCELLED" }, anonymizedAt: null, reminderSentAt: null, reminderFailures: { lt: REMINDER_MAX_FAILURES } },
        select: { id: true, firstName: true, lastName: true, email: true, reminderFailures: true },
      },
      // Everyone the reminder is for, stamped or capped included: 0 = nobody registered yet (AUD-4-10).
      _count: { select: { registrations: { where: { paymentStatus: { not: "CANCELLED" }, anonymizedAt: null } } } },
    },
  })

  let eventsReminded = 0
  let emailsSent = 0
  let emailsFailed = 0

  // Read once per sweep (the DB row is cached) so reminder emails carry the
  // Settings-UI-configured church name, not just the CHURCH_NAME env var.
  const { name: churchName } = await getChurchSettings()

  for (const event of candidates) {
    if (!isReminderDue(event, now)) continue
    // Nobody registered yet: leave the event unclaimed and unmarked so a later sweep inside the window still reaches
    // people who register after it opened (AUD-4-10). Everyone already stamped or capped still runs the claim and
    // mark path below, so the event closes.
    if (event._count.registrations === 0) continue

    // Atomic claim via a recoverable lease: the SELECT above
    // and this UPDATE are two separate round trips, so an overlapping cron
    // run (or a manual + scheduled run) can see the same not-yet-marked
    // event. Claim only if no lease is held, or the held lease is stale (past
    // REMINDER_LEASE_MS) — a genuine crash's abandoned claim gets reclaimed
    // by a later sweep instead of the event staying permanently "reminded"
    // with nothing delivered. Re-checking reminderSentAt: null too so an
    // event already durably marked sent by another run's successful
    // completion is never re-claimed.
    // Fresh wall-clock per event, not the request-start `now`: after a slow
    // earlier event, a claim stamped with `now` would already be stale and
    // immediately reclaimable by an overlapping sweep.
    // Schedule the claim is made under. Edits re-arm by clearing reminderSentAt
    // but leave the lease, so every lease-keyed write below also matches on this
    // schedule: an edit mid-send makes the marker/renewal match 0 rows instead of
    // stamping the OLD schedule's send onto the NEW one.
    const schedule = { date: event.date, reminderDaysBefore: event.reminderDaysBefore }
    const claimAt = new Date(Math.max(Date.now(), now.getTime()))
    const leaseStaleBefore = new Date(claimAt.getTime() - REMINDER_LEASE_MS)
    const claim = await prisma.event.updateMany({
      where: {
        id: event.id,
        reminderSentAt: null,
        // Schedule fence: if the date or lead time was edited after the
        // snapshot above, the claim matches 0 rows and this stale send is skipped.
        ...schedule,
        OR: [{ reminderClaimedAt: null }, { reminderClaimedAt: { lt: leaseStaleBefore } }],
      },
      data: { reminderClaimedAt: claimAt },
    })
    if (claim.count === 0) continue // another run holds an active lease, or already sent

    const eventDateLabel = event.date!.toLocaleString(APP_LOCALE, {
      weekday: "short", day: "numeric", month: "short", year: "numeric",
      hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE,
    })
    const organizers = Array.isArray(event.organizers)
      ? (event.organizers as unknown as Organizer[])
      : undefined
    let eventSent = 0
    let eventFailed = 0
    // Failed recipients this run; counted against the cap only after the loop, and only if something was delivered.
    const failedRegs: { id: number; failures: number }[] = []
    // Current lease value — the fence every later write keys on. Renewed before
    // each chunk after the first so a long/slow send loop can't outlive
    // REMINDER_LEASE_MS and let an overlapping sweep reclaim and re-deliver
    //. If renewal matches nothing, another run has reclaimed the stale
    // lease and owns the event now: stop sending, and leave the durable marker
    // to that run.
    let lease = claimAt
    let leaseLost = false
    for (let i = 0; i < event.registrations.length; i += SEND_CHUNK_SIZE) {
      if (i > 0) {
        const renewed = new Date(Math.max(Date.now(), lease.getTime() + 1))
        const renewal = await prisma.event.updateMany({
          where: { id: event.id, reminderSentAt: null, reminderClaimedAt: lease, ...schedule },
          data: { reminderClaimedAt: renewed },
        })
        if (renewal.count === 0) {
          leaseLost = true
          break
        }
        lease = renewed
      }
      const chunk = event.registrations.slice(i, i + SEND_CHUNK_SIZE)
      const results = await Promise.allSettled(
        chunk.map((reg) =>
          sendEventReminderEmail(safeDecrypt(reg.email), {
            churchName,
            firstName: reg.firstName,
            eventTitle: event.title,
            eventDateLabel,
            eventLocation: event.location ?? undefined,
            organizers,
          })
        )
      )
      const deliveredIds: number[] = []
      results.forEach((r, idx) => {
        // One bad address must not abort the batch; sendEmail already retries
        // transient SMTP. Count and continue.
        if (r.status === "fulfilled") { eventSent++; deliveredIds.push(chunk[idx].id) }
        else {
          eventFailed++
          failedRegs.push({ id: chunk[idx].id, failures: chunk[idx].reminderFailures })
        }
      })
      await markRegistrationsReminded(deliveredIds, now, event.id)
    }
    emailsSent += eventSent
    emailsFailed += eventFailed
    if (leaseLost) {
      console.error(
        `[reminderSweep] event ${event.id} "${event.title}": lease lost mid-send after ${eventSent} sent — another sweep reclaimed it; stopping this run's sends`
      )
      continue
    }
    // If EVERY send for this event failed (e.g. SMTP fully down), release the lease (the durable marker was never
    // set) so the next sweep retries, and do NOT count it against anyone's cap: an outage must not burn retries
    // (#1029). With at least one delivery the mail path works, so each failure is a per-recipient problem: bump
    // its counter. Best-effort and not atomic with the send, so a concurrent sweep may double-increment (the
    // cap is then reached a little early, never exceeded). Recipients now at the cap are given up on; the event
    // closes below only when none remain retryable. `registrations.length > 0` (retryable recipients) is deliberately
    // not the `_count` test above: that one skips events nobody registered for, this one only fires when sends were tried.
    if (event.registrations.length > 0 && eventSent === 0) {
      await prisma.event.updateMany({
        where: { id: event.id, reminderClaimedAt: lease },
        data: { reminderClaimedAt: null },
      })
      console.error(
        `[reminderSweep] event ${event.id} "${event.title}": all ${eventFailed} reminder send(s) failed; released claim for retry`
      )
      continue
    }
    await markRegistrationsFailed(failedRegs.map((f) => f.id), event.id)
    const gaveUp = failedRegs.filter((f) => f.failures + 1 >= REMINDER_MAX_FAILURES).length
    if (gaveUp > 0) {
      console.error(
        `[reminderSweep] event ${event.id} "${event.title}": gave up on ${gaveUp} recipient(s) after ${REMINDER_MAX_FAILURES} failed attempts`
      )
    }
    if (failedRegs.length > gaveUp) {
      await prisma.event.updateMany({
        where: { id: event.id, reminderClaimedAt: lease },
        data: { reminderClaimedAt: null },
      })
      console.error(
        `[reminderSweep] event ${event.id} "${event.title}": partial reminder delivery — ${eventSent} sent, ${eventFailed} failed; released claim, a later sweep retries only the failed recipients`
      )
      continue
    }
    // Delivery work is done (or there was nothing to deliver) — only now is
    // the durable "sent" marker set, and the lease released. This
    // write is idempotency-critical: if it never lands, reminderSentAt
    // stays null and a later stale-lease reclaim re-selects the event, but
    // per-registration stamps keep already-emailed people from being re-sent. Retry a transient blip (the WHERE keys on reminderClaimedAt=lease,
    // so a retry after a silent success is a harmless no-op); if it still
    // fails, loud-log rather than abort the whole sweep. Keying on this run's
    // current `lease` keeps the retry safe even across an intervening reclaim.
    // A first-attempt zero-row match means the lease went stale during the last
    // chunk and another sweep reclaimed it — this run no longer owns the
    // marker, so surface it rather than report success. (A zero match on a
    // retry is expected after a silently-committed earlier attempt.)
    let marked = false
    let markLost = false
    for (let attempt = 1; attempt <= 3 && !marked; attempt++) {
      try {
        const mark = await prisma.event.updateMany({
          where: { id: event.id, reminderClaimedAt: lease, ...schedule },
          data: { reminderSentAt: now, reminderClaimedAt: null },
        })
        marked = true
        markLost = attempt === 1 && mark.count === 0
      } catch (err) {
        if (attempt === 3) {
          console.error(
            `[reminderSweep] event ${event.id} "${event.title}": delivered but failed to persist the durable sent marker after ${attempt} attempts — a later sweep may resend; ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }
    if (markLost) {
      console.error(
        `[reminderSweep] event ${event.id} "${event.title}": lease lost before the durable sent marker after ${eventSent} sent — another sweep reclaimed it and may resend`
      )
      continue
    }
    eventsReminded++
  }

  return { eventsReminded, emailsSent, emailsFailed }
}
