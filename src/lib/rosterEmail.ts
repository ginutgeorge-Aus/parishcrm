import { prisma } from "@/lib/prisma"
import { safeDecrypt } from "@/lib/crypto"
import { DECRYPTION_ERROR_PLACEHOLDER } from "@/lib/cryptoCore"
import { sendRosterAssignmentEmail } from "@/lib/email"
import { getChurchSettings } from "@/lib/churchSettings"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { issueRosterToken } from "@/lib/rosterToken"
import { rosterSecret } from "@/lib/rosterConfirm"
import type { RosterAssignmentData } from "@/lib/emails/RosterAssignmentEmail"

/** Volunteers are reminded this many days before the service starts (#629). */
export const ROSTER_REMINDER_DAYS = 3

/**
 * Lease on a reminder claim. A crashed or failed send keeps its claim and is retried only once it goes
 * stale, so a permanently bad address is tried about every 6 hours (at most ~12 times over the 3-day
 * window) rather than every sweep. There is no failure counter column, so this lease is the retry bound.
 */
export const ROSTER_REMINDER_LEASE_MS = 6 * 60 * 60 * 1000

/** Concurrent sends per chunk, so a big roster does not serialise SMTP round trips. */
const SEND_CHUNK_SIZE = 10

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Safe error label for logs: the error class only. SMTP/DB messages can echo the recipient address,
 * so the message text is never logged.
 * @param err - Caught value.
 * @returns The error's class name, or "UnknownError" for a non-Error throw.
 */
function errClass(err: unknown): string {
  return err instanceof Error ? err.name : "UnknownError"
}

/** Fields loaded for an email: only what the message needs. */
const EMAIL_SELECT = {
  id: true,
  person: { select: { firstName: true, email: true, emailConsent: true, archivedAt: true } },
  slot: {
    select: {
      role: { select: { name: true } },
      service: { select: { title: true, startsAt: true, endsAt: true, location: true } },
    },
  },
} as const

type EmailRow = {
  id: number
  person: { firstName: string; email: string | null; emailConsent: boolean; archivedAt: Date | null }
  slot: { role: { name: string }; service: { title: string; startsAt: Date; endsAt: Date; location: string } }
}

/**
 * Absolute URL of the public confirm/decline page for a token. Built off AUTH_URL's origin.
 * @param token - Signed roster token.
 * @throws When AUTH_URL is unset or not a valid URL, so a broken link is never mailed.
 */
function respondUrl(token: string): string {
  const base = process.env.AUTH_URL
  if (!base) throw new Error("AUTH_URL is not set; cannot build roster links")
  return new URL(`/roster/respond/${encodeURIComponent(token)}`, new URL(base).origin).toString()
}

/**
 * Send one roster email for an assignment row. Returns false (nothing sent) when the person has no
 * email, opted out of email, or is archived; throws when the send itself fails.
 * @param row - Assignment with person and service.
 * @param kind - "assigned" or "reminder".
 * @param churchName - Church name for the layout.
 * @param nowMs - Current time, ms (token issue time).
 */
async function sendOne(row: EmailRow, kind: RosterAssignmentData["kind"], churchName: string, nowMs: number): Promise<boolean> {
  const { person, slot } = row
  if (!person.email || !person.emailConsent || person.archivedAt) return false
  const to = safeDecrypt(person.email)
  // safeDecrypt returns a placeholder (not "") for unreadable ciphertext: never mail that.
  if (!to || to === DECRYPTION_ERROR_PLACEHOLDER) return false
  const { service } = slot
  const ttl = Math.max(service.endsAt.getTime() - nowMs, 60 * 60 * 1000)
  const id = String(row.id)
  const secret = rosterSecret()
  await sendRosterAssignmentEmail(to, {
    kind,
    churchName,
    firstName: person.firstName,
    roleName: slot.role.name,
    serviceTitle: service.title,
    serviceWhenLabel: service.startsAt.toLocaleString(APP_LOCALE, {
      weekday: "short", day: "numeric", month: "short", year: "numeric",
      hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE,
    }),
    location: service.location || undefined,
    confirmUrl: respondUrl(issueRosterToken(id, "confirm", secret, nowMs, ttl)),
    declineUrl: respondUrl(issueRosterToken(id, "decline", secret, nowMs, ttl)),
  })
  return true
}

/**
 * Email a volunteer right after staff roster them. Best effort and fire-once: it runs after the
 * assignment is committed, never throws (a mail failure must not undo the rostering), and the
 * pre-service reminder still goes out via {@link runRosterReminderSweep}.
 * @param assignmentId - Id of the new RosterAssignment.
 * @returns True when an email was sent.
 */
export async function sendRosterAssignedEmail(assignmentId: number): Promise<boolean> {
  try {
    const row = await prisma.rosterAssignment.findUnique({ where: { id: assignmentId }, select: EMAIL_SELECT })
    if (!row) return false
    const { name } = await getChurchSettings()
    const nowMs = Date.now()
    const sent = await sendOne(row, "assigned", name, nowMs)
    // Short notice: the service is already inside the reminder window, so this email doubles as the
    // reminder. Stamp it so the next sweep does not send a near-identical second email.
    if (sent && row.slot.service.startsAt.getTime() <= nowMs + ROSTER_REMINDER_DAYS * DAY_MS) {
      await prisma.rosterAssignment.updateMany({ where: { id: assignmentId, reminderSentAt: null }, data: { reminderSentAt: new Date(nowMs) } })
    }
    return sent
  } catch (err) {
    console.error(`[rosterEmail] assignment ${assignmentId}: assigned email failed; ${errClass(err)}`)
    return false
  }
}

/**
 * Stamp a delivered reminder. Retries a transient write failure (3 attempts, like the event sweep) and
 * logs instead of throwing, so a blip after a successful send is not counted as a failed send.
 * @param id - Assignment id.
 * @param now - Sweep time, also the claim value this run holds.
 */
async function markSent(id: number, now: Date): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await prisma.rosterAssignment.updateMany({
        where: { id, reminderClaimedAt: now },
        data: { reminderSentAt: now, reminderClaimedAt: null },
      })
      return
    } catch (err) {
      if (attempt === 3) {
        console.error(`[rosterEmail] assignment ${id}: delivered but failed to persist the sent marker; a later sweep may resend; ${errClass(err)}`)
      }
    }
  }
}

/**
 * Auth-free sweep: remind rostered volunteers whose service starts within {@link ROSTER_REMINDER_DAYS}.
 * Idempotent per assignment, modelled on the event reminder sweep: a recoverable lease
 * (`reminderClaimedAt`) is taken before sending, and the durable `reminderSentAt` is set only after
 * the send succeeds, so an overlapping run or a restart never double-sends. A failed send keeps its
 * lease and is retried once it goes stale. DECLINED rows, archived people and email opt-outs are skipped.
 * @param now - Sweep time; also the stored sent timestamp.
 * @returns Counts of emails sent and failed this run.
 */
export async function runRosterReminderSweep(now: Date): Promise<{ rosterEmailsSent: number; rosterEmailsFailed: number }> {
  const leaseStaleBefore = new Date(now.getTime() - ROSTER_REMINDER_LEASE_MS)
  const due = await prisma.rosterAssignment.findMany({
    where: {
      status: { not: "DECLINED" },
      // Ineligible people are filtered here, not after claiming, so an opt-out is never stamped as
      // "sent" (they still get a reminder if they re-subscribe before the service).
      person: { archivedAt: null, emailConsent: true, email: { not: null } },
      reminderSentAt: null,
      OR: [{ reminderClaimedAt: null }, { reminderClaimedAt: { lt: leaseStaleBefore } }],
      slot: { service: { startsAt: { gt: now, lte: new Date(now.getTime() + ROSTER_REMINDER_DAYS * DAY_MS) } } },
    },
    select: EMAIL_SELECT,
    orderBy: { id: "asc" },
  })
  let rosterEmailsSent = 0
  let rosterEmailsFailed = 0
  if (due.length === 0) return { rosterEmailsSent, rosterEmailsFailed }
  const { name: churchName } = await getChurchSettings()

  for (let i = 0; i < due.length; i += SEND_CHUNK_SIZE) {
    const results = await Promise.allSettled(
      due.slice(i, i + SEND_CHUNK_SIZE).map(async (row) => {
        // Atomic claim: only one overlapping run wins the row.
        const claim = await prisma.rosterAssignment.updateMany({
          where: {
            id: row.id,
            reminderSentAt: null,
            OR: [{ reminderClaimedAt: null }, { reminderClaimedAt: { lt: leaseStaleBefore } }],
          },
          data: { reminderClaimedAt: now },
        })
        if (claim.count === 0) return "skipped" as const
        // A false return is an unreadable address: nothing to send, so close the row out.
        const sent = await sendOne(row, "reminder", churchName, now.getTime())
        await markSent(row.id, now)
        return sent ? ("sent" as const) : ("skipped" as const)
      }),
    )
    for (const r of results) {
      if (r.status === "rejected") {
        rosterEmailsFailed++
        console.error(`[rosterEmail] reminder failed; ${errClass(r.reason)}`)
      } else if (r.value === "sent") rosterEmailsSent++
    }
  }
  return { rosterEmailsSent, rosterEmailsFailed }
}
