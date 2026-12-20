"use server"

import { requireRole } from "@/lib/requireRole"
import { logger } from "@/lib/logger"
import { canEdit } from "@/lib/roleGuard"
import { prisma } from "@/lib/prisma"
import { decrypt } from "@/lib/crypto"
import { logAudit } from "@/lib/audit"
import { getBirthdayTemplate } from "@/lib/actions/settings"
import { renderBirthdayEmail } from "@/lib/birthdayTemplate"
import { getChurchSettings } from "@/lib/churchSettings"
import { pronouns } from "@/lib/pronouns"
import { upcomingBirthdays, BIRTHDAY_WINDOWS, type BirthdayPerson } from "@/lib/birthdays"
import { sydneyToday, sydneyTodayYMD } from "@/lib/dates"
import { claimCelebrationSend, occasionSendDate, daysUntilNextOccurrence, BIRTHDAY_ACTION } from "@/lib/celebrationClaim"
import { deliverCelebration } from "@/lib/celebrationDeliver"
import type { ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"

/** Send one birthday email. Editors only. */
export async function sendBirthdayEmail(personId: number): Promise<ActionResultWithSuccess> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off

  const person = await prisma.person.findUnique({
    where: { id: personId },
    select: { id: true, firstName: true, email: true, emailConsent: true, archivedAt: true, gender: true, dateOfBirth: true, family: { select: { noGreetings: true } } },
  })
  if (!person || person.archivedAt) return { error: "Member not found" }
  if (person.family?.noGreetings) return { error: "This family is set to receive no greetings" }
  if (!person.emailConsent) return { error: "Member has not consented to email" }
  // decrypt throws on a corrupt/rotated-key ciphertext — catch it so the action
  // returns a clean error instead of an unhandled 500. Mirrors the per-row
  // try/catch in sendBirthdayEmailsBulk.
  let email = ""
  let dob: Date | null = null
  try {
    email = person.email ? decrypt(person.email) : ""
    dob = person.dateOfBirth ? new Date(decrypt(person.dateOfBirth)) : null
  } catch {
    return { error: "Member's email could not be read — run the key rotation/backfill script to repair it" }
  }
  if (!email) return { error: "Member has no email address" }

  // Render before claiming: a throw here must not strand a PENDING claim that later turns UNKNOWN (AUD-5-51).
  const template = await getBirthdayTemplate()
  const { name: churchName } = await getChurchSettings()
  const { subject, html, text } = renderBirthdayEmail(template, { firstName: person.firstName, ...pronouns(person.gender), churchName })

  // Atomic delivery reservation, shared with the daily cron sweep. It claims the birthday's own day
  // (AUD-5-48), so an early manual send is not repeated by the sweep on the day.
  const today = sydneyToday()
  const sendDate = dob && !Number.isNaN(dob.getTime()) ? occasionSendDate(daysUntilNextOccurrence(dob, today), today) : sydneyTodayYMD()
  const claimed = await claimCelebrationSend(personId, BIRTHDAY_ACTION, sendDate)
  if (!claimed) return { error: `A birthday email was already sent to ${person.firstName} for this birthday` }

  const delivered = await deliverCelebration(email, subject, html, text, personId, BIRTHDAY_ACTION, sendDate)
  if (!delivered) return { error: "Email delivery failed" }
  await logAudit(gate.actor, "BIRTHDAY_EMAIL_SENT", "Person", personId)
  return { success: `Birthday email sent to ${person.firstName}` }
}

type BirthdayCandidateRow = {
  id: number
  firstName: string
  lastName: string
  dateOfBirth: string | null
  email: string | null
  emailConsent: boolean
  gender: BirthdayPerson["gender"]
  family: BirthdayPerson["family"]
}

// Decrypts one candidate row into a BirthdayPerson, or null when it can't be
// used (no DOB, undecryptable field, or a garbage decrypted date). A single
// corrupt/legacy ciphertext must not abort the whole batch for everyone.
function toBirthdayPersonOrNull(p: BirthdayCandidateRow): BirthdayPerson | null {
  // The where clause filters `dateOfBirth: { not: null }`, but the Prisma
  // select types it `string | null`. Guard explicitly instead of casting so a
  // null never reaches decrypt() (which would throw / return garbage).
  if (!p.dateOfBirth) return null
  try {
    const dateOfBirth = new Date(decrypt(p.dateOfBirth))
    // A decrypt that returns non-date text yields an Invalid Date that would
    // poison the whole window calc/sort. Skip the record.
    if (Number.isNaN(dateOfBirth.getTime())) return null
    return {
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      dateOfBirth,
      email: p.email ? decrypt(p.email) : null,
      emailConsent: p.emailConsent,
      gender: p.gender,
      family: p.family,
    }
  } catch {
    // Skip — but do NOT log the member id or the raw exception: this stdout is
    // readable by anyone with log access and would couple a member identifier
    // with the failure. Repair undecryptable rows via the rotation /
    // encrypt-* backfill scripts, not by reading logs.
    logger.error("[birthday] skipped a member with an undecryptable field (run the rotation/backfill script to repair)")
    return null
  }
}

// Attempts to send one due person's bulk birthday email under the atomic
// delivery claim shared with the cron sweep and the single-recipient send.
// Returns which bucket the attempt landed in so the caller just tallies.
async function sendBulkBirthdayEmail(
  p: BirthdayPerson,
  template: Awaited<ReturnType<typeof getBirthdayTemplate>>,
  churchName: string,
  sendDate: string,
): Promise<"sent" | "skipped" | "failed"> {
  if (!p.emailConsent || !p.email) return "skipped"
  const { subject, html, text } = renderBirthdayEmail(template, { firstName: p.firstName, ...pronouns(p.gender), churchName })
  // Atomic delivery reservation, shared with the cron sweep and the
  // single-recipient send — a person is never emailed twice for the same
  // occasion day regardless of which path triggers it.
  const claimed = await claimCelebrationSend(p.id, BIRTHDAY_ACTION, sendDate)
  if (!claimed) return "skipped"
  return (await deliverCelebration(p.email, subject, html, text, p.id, BIRTHDAY_ACTION, sendDate)) ? "sent" : "failed"
}

/**
 * Send birthday emails in bulk. Editors only.
 * @param windowDays page window, validated only (bulk send is due-today only)
 * @returns tallies plus `sentIds`, the person ids actually emailed (so a client never marks a row the server excluded or skipped as sent)
 */
export async function sendBirthdayEmailsBulk(
  windowDays: number,
): Promise<{ sent: number; skipped: number; failed: number; sentIds: number[] } | { error: string }> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off
  if (!BIRTHDAY_WINDOWS.includes(windowDays as (typeof BIRTHDAY_WINDOWS)[number])) {
    return { error: "Invalid window" }
  }

  const rows = await prisma.person.findMany({
    where: { dateOfBirth: { not: null }, archivedAt: null, family: { noGreetings: false } },
    select: {
      id: true, firstName: true, lastName: true, dateOfBirth: true,
      email: true, emailConsent: true, gender: true, family: { select: { name: true } },
    },
  })

  const people: BirthdayPerson[] = []
  for (const p of rows) {
    const person = toBirthdayPersonOrNull(p)
    if (person) people.push(person)
  }

  const today = sydneyToday()
  const upcoming = upcomingBirthdays(people, 0, today) // PO-approved: bulk send is due-today only; the window just validates the page's range
  const template = await getBirthdayTemplate()
  const { name: churchName } = await getChurchSettings()

  let sent = 0
  let failed = 0
  let skipped = 0
  const sentIds: number[] = []
  for (const p of upcoming) {
    // Claim the birthday's own day (AUD-5-48): pressing the button again, or the daily sweep on the day, finds it sent.
    const result = await sendBulkBirthdayEmail(p, template, churchName, occasionSendDate(p.daysUntil, today))
    if (result === "sent") { sent++; sentIds.push(p.id) }
    else if (result === "skipped") skipped++
    else failed++
  }

  const userId = gate.actor
  // window: 0 = due-today only (bulk send ignores the page window; windowDays only validates the input)
  await logAudit(userId, "BIRTHDAY_EMAIL_BATCH_SENT", "Person", undefined, { window: 0, sent, skipped, failed })
  return { sent, skipped, failed, sentIds }
}
