import { COUPLE_NOT_DECEASED } from "@/lib/deceased"
import { decrypt } from "@/lib/crypto"
import { logAudit } from "@/lib/audit"
import { logger } from "@/lib/logger"
import { bearerOk } from "@/lib/cronAuth"
import { prisma } from "@/lib/prisma"
import { sydneyToday, sydneyTodayYMD } from "@/lib/dates"
import { readAutoEmailFlags, readBirthdayTemplate, readAnniversaryTemplate } from "@/lib/celebrationSettings"
import { renderBirthdayEmail } from "@/lib/birthdayTemplate"
import { renderAnniversaryEmail } from "@/lib/anniversaryTemplate"
import { getChurchSettings } from "@/lib/churchSettings"
import { pronouns } from "@/lib/pronouns"
import { upcomingBirthdays, type BirthdayPerson } from "@/lib/birthdays"
import { upcomingAnniversaries, type AnniversaryFamily, type FamilyRoleLite } from "@/lib/anniversaries"
import { claimCelebrationSend, hasLiveCelebrationSlot, isCelebrationUnresolved, BIRTHDAY_ACTION, ANNIVERSARY_ACTION, type CelebrationAction } from "@/lib/celebrationClaim"
import { DeliveryStatus } from "@/lib/generated/prisma/enums"
import { deliverCelebration } from "@/lib/celebrationDeliver"

// inFlight: lost the claim to a slot still unresolved elsewhere (PENDING/FAILED); only present when > 0.
type Counts = { sent: number; skipped: number; failed: number; inFlight?: number }
const ZERO: Counts = { sent: 0, skipped: 0, failed: 0 }

/**
 * Daily celebration-email sweep (Phase 2). Bearer-authed like the reminder
 * sweep. Reuses the Phase 1 pure matchers/templates at window 0 (exact-today),
 * then once more for yesterday so a missed day is caught up (AUD-6-09).
 *
 * Idempotent via an atomic DB-backed delivery reservation:
 * `claimCelebrationSend` is called BEFORE each send and only the invocation
 * that wins the claim (create succeeds, or a FAILED slot is reclaimed) sends
 * — a re-run, manual-send overlap, or a second recipient loop can never
 * double-deliver, because the claim itself (not a preflight read) is the
 * atomic decision point. The sweep runs with no session, so it reads
 * settings via the auth-free readers (the gated `getAutoEmailFlags`/
 * `get*Template` would return off/defaults here) and audits with a null
 * (System) actor.
 */
export async function sendDueCelebrations(
  authorization: string | null,
  now: Date,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    // Loud, not silent — an unset secret means celebration emails never send.
    // Mirrors the reminder sweep: fail the run (503) so the
    // misconfiguration is visible rather than a green no-op.
    console.error("[celebrationSweep] CRON_SECRET unset — celebration email sweep is DISABLED")
    return { status: 503, body: { error: "CRON_SECRET unset — celebration emails disabled" } }
  }
  if (!bearerOk(authorization, secret)) return { status: 401, body: { error: "Unauthorized" } }
  return { status: 200, body: await runCelebrationSweep(now) }
}

/**
 * Auth-free core — called by the cron route (after auth) and the in-app scheduler. Sends today's
 * celebrations, then catches up yesterday's (AUD-6-09).
 * @param now - Run instant; picks the Sydney day.
 * @returns Per-kind counts for today and for the catch-up pass.
 */
export async function runCelebrationSweep(now: Date): Promise<Record<string, unknown>> {
  await pruneCelebrationSends(now)

  const flags = await readAutoEmailFlags()
  const today = sydneyToday(now)
  const sendDate = sydneyTodayYMD(now)
  // Catch-up (AUD-6-09): also look back one Sydney day, so a day lost to downtime or to 3 failed attempts is
  // sent the next day. Calendar dates are UTC-midnight instants, so minus 24 h is exactly the previous day
  // (no DST shift). Yesterday's celebrations are claimed under yesterday's slot, so a slot already SENT,
  // UNKNOWN or in flight is never sent again; a FAILED or missing one is retried.
  const yesterday = new Date(today.getTime() - 86_400_000)
  const todayPass: Pass = { day: today, sendDate }
  const catchUp: Pass = { day: yesterday, sendDate: yesterday.toISOString().slice(0, 10), todaySendDate: sendDate }

  // Today first: the catch-up then sees today's claims and skips anyone already handled today.
  const birthdays = flags.birthday ? await sendDueBirthdays(todayPass) : ZERO
  const anniversaries = flags.anniversary ? await sendDueAnniversaries(todayPass) : ZERO
  const lateBirthdays = flags.birthday ? await sendDueBirthdays(catchUp) : ZERO
  const lateAnniversaries = flags.anniversary ? await sendDueAnniversaries(catchUp) : ZERO

  return { birthdays, anniversaries, catchUp: { birthdays: lateBirthdays, anniversaries: lateAnniversaries } }
}

// Slots older than this are dead weight: the catch-up pass only looks back one day and bulk sends are
// due-today only. Birthday rows also hold a readable day and month of birth, so they are not kept (AUD-5-50).
const SEND_LOG_RETENTION_DAYS = 7
// UNKNOWN rows are terminal and may mean the mail is already out, so they outlive the normal window as a
// guard against a re-send, but still go eventually: they hold the same day and month of birth.
const UNKNOWN_RETENTION_DAYS = 90

/**
 * Deletes celebration send-log rows older than the retention window (UNKNOWN rows: the longer one).
 * Best-effort: a failure is logged and never blocks the day's sends.
 * @param now - Run instant; picks the Sydney day.
 */
async function pruneCelebrationSends(now: Date): Promise<void> {
  const cutoffFor = (days: number) => new Date(sydneyToday(now).getTime() - days * 86_400_000).toISOString().slice(0, 10)
  try {
    await prisma.celebrationSend.deleteMany({
      where: {
        OR: [
          { sendDate: { lt: cutoffFor(SEND_LOG_RETENTION_DAYS) }, status: { not: DeliveryStatus.UNKNOWN } },
          { sendDate: { lt: cutoffFor(UNKNOWN_RETENTION_DAYS) }, status: DeliveryStatus.UNKNOWN },
        ],
      },
    })
  } catch (e) {
    logger.error(`[celebration] send-log cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * One sweep pass. `day` is the celebration date matched (UTC midnight) and `sendDate` the claim slot's
 * Sydney day. On the catch-up pass `todaySendDate` is set: a recipient who already holds a live slot today
 * (for example a manual send earlier today) is skipped, so the catch-up never repeats it.
 */
type Pass = { day: Date; sendDate: string; todaySendDate?: string }

/**
 * Catch-up skip check: true when today's slot for this recipient is already held or sent.
 * @param pass - Current pass.
 * @param personId - Recipient person id.
 * @param action - Celebration kind.
 * @returns True when this recipient must be skipped.
 */
async function handledToday(pass: Pass, personId: number, action: CelebrationAction): Promise<boolean> {
  return !!pass.todaySendDate && (await hasLiveCelebrationSlot(personId, action, pass.todaySendDate))
}

/**
 * Extra audit metadata for a catch-up batch row.
 * @param pass - Current pass.
 * @returns `{ catchUpFor }` on the catch-up pass, else nothing.
 */
function catchUpMeta(pass: Pass): { catchUpFor?: string } {
  return pass.todaySendDate ? { catchUpFor: pass.sendDate } : {}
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
// used (no DOB, undecryptable field, or a garbage decrypted date). Split out
// of the per-row try/catch below — one corrupt/legacy ciphertext must not
// abort the batch for everyone. Mirrors the manual bulk send exactly.
function toBirthdayPersonOrNull(p: BirthdayCandidateRow): BirthdayPerson | null {
  if (!p.dateOfBirth) return null
  try {
    const dateOfBirth = new Date(decrypt(p.dateOfBirth))
    if (Number.isNaN(dateOfBirth.getTime())) return null
    return {
      id: p.id, firstName: p.firstName, lastName: p.lastName, dateOfBirth,
      email: p.email ? decrypt(p.email) : null, emailConsent: p.emailConsent,
      gender: p.gender, family: p.family,
    }
  } catch {
    logger.error("[celebration] skipped a member with an undecryptable field (run the rotation/backfill script to repair)")
    return null
  }
}

/**
 * Attempts to send one person's due birthday email under the atomic delivery claim for the pass's slot day.
 * @param p - Due person.
 * @param template - Birthday template.
 * @param churchName - Church name for the template.
 * @param pass - Today's pass or the catch-up pass.
 * @returns Which bucket the attempt landed in, so the caller just tallies.
 */
async function sendCelebrationBirthday(
  p: BirthdayPerson,
  template: Awaited<ReturnType<typeof readBirthdayTemplate>>,
  churchName: string,
  pass: Pass,
): Promise<"sent" | "skipped" | "failed" | "inFlight"> {
  if (!p.emailConsent || !p.email) return "skipped"
  const { sendDate } = pass
  if (await handledToday(pass, p.id, BIRTHDAY_ACTION)) return "skipped"
  // Re-read the flag: an editor may have marked this person deceased since the batch was loaded.
  if (await prisma.person.count({ where: { id: p.id, deceasedAt: null } }) === 0) return "skipped"
  // Atomic claim BEFORE sending — see claimCelebrationSend. A false
  // return means another invocation already holds or resolved today's slot
  // for this person; this invocation must not send.
  const claimed = await claimCelebrationSend(p.id, BIRTHDAY_ACTION, sendDate)
  if (!claimed) return (await isCelebrationUnresolved(p.id, BIRTHDAY_ACTION, sendDate)) ? "inFlight" : "skipped"
  const { subject, html, text } = renderBirthdayEmail(template, { firstName: p.firstName, ...pronouns(p.gender), churchName })
  if (await deliverCelebration(p.email, subject, html, text, p.id, BIRTHDAY_ACTION, sendDate)) {
    await logAudit(null, BIRTHDAY_ACTION, "Person", p.id)
    return "sent"
  }
  return "failed"
}

/**
 * Sends the birthdays falling on `pass.day`, claimed under `pass.sendDate`.
 * @param pass - Today's pass or the catch-up pass.
 * @returns Sent/skipped/failed (and inFlight when > 0) counts.
 */
async function sendDueBirthdays(pass: Pass): Promise<Counts> {
  const rows = await prisma.person.findMany({
    where: { dateOfBirth: { not: null }, archivedAt: null, deceasedAt: null, family: { noGreetings: false } },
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

  const due = upcomingBirthdays(people, 0, pass.day)
  const template = await readBirthdayTemplate()
  const { name: churchName } = await getChurchSettings()

  let sent = 0, skipped = 0, failed = 0, inFlight = 0
  for (const p of due) {
    const result = await sendCelebrationBirthday(p, template, churchName, pass)
    if (result === "sent") sent++
    else if (result === "skipped") skipped++
    else if (result === "inFlight") inFlight++
    else failed++
  }
  // Total-failure signal: if every attempted send failed (likely an SMTP outage)
  // emit a loud error — otherwise the outage is invisible in a fire-and-forget
  // cron. Mirrors reminderSweep's all-failed guard. A failed slot is retried later
  // the same day and once more by the next day's catch-up pass (AUD-6-09).
  if (failed > 0 && sent === 0)
    logger.error(`[celebration] all ${failed} birthday email(s) for ${pass.sendDate} failed to send — likely an SMTP outage; the in-app scheduler retries (max 3 attempts a day, plus the next day's catch-up), investigate`)
  // Only when something was attempted: an idle daily run would add ~365 noise rows a year (AUD-6-18).
  if (sent + failed > 0) await logAudit(null, "BIRTHDAY_EMAIL_BATCH_SENT", "Person", undefined, { window: 0, ...catchUpMeta(pass), sent, skipped, failed })
  return inFlight ? { sent, skipped, failed, inFlight } : { sent, skipped, failed }
}

/**
 * Sends the wedding anniversaries falling on `pass.day` to both spouses, claimed under `pass.sendDate`.
 * @param pass - Today's pass or the catch-up pass.
 * @returns Sent/skipped/failed (and inFlight when > 0) counts, per recipient.
 */
async function sendDueAnniversaries(pass: Pass): Promise<Counts> {
  const { sendDate } = pass
  const rows = await prisma.family.findMany({
    where: { marriageDate: { not: null }, archivedAt: null, noGreetings: false, ...COUPLE_NOT_DECEASED },
    select: {
      id: true, name: true, marriageDate: true,
      people: {
        where: { archivedAt: null, role: { in: ["HEAD", "SPOUSE"] } },
        select: { id: true, firstName: true, role: true, email: true, emailConsent: true },
      },
    },
  })

  const families: AnniversaryFamily[] = rows.map((f) => ({
    id: f.id, name: f.name, marriageDate: f.marriageDate as Date,
    people: f.people.map((p) => {
      let email: string | null = null
      try { email = p.email ? decrypt(p.email) : null }
      catch { email = null; logger.error("[celebration] undecryptable anniversary recipient email skipped (run rotation/backfill)") }
      return { id: p.id, firstName: p.firstName, role: p.role as FamilyRoleLite, email, emailConsent: p.emailConsent }
    }),
  }))

  const due = upcomingAnniversaries(families, 0, pass.day)
  const template = await readAnniversaryTemplate()
  const { name: churchName } = await getChurchSettings()

  let sent = 0, skipped = 0, failed = 0, inFlight = 0
  for (const d of due) {
    // Re-check the whole couple: a spouse may have been marked deceased since the batch was loaded.
    if (await prisma.family.count({ where: { id: d.familyId, ...COUPLE_NOT_DECEASED } }) === 0) { skipped += d.recipients.length; continue }
    const { subject, html, text } = renderAnniversaryEmail(template, { names: d.coupleNames, years: String(d.yearsMarried), churchName })
    for (const r of d.recipients) {
      if (!r.emailConsent || !r.email) { skipped++; continue }
      if (await handledToday(pass, r.id, ANNIVERSARY_ACTION)) { skipped++; continue }
      const claimed = await claimCelebrationSend(r.id, ANNIVERSARY_ACTION, sendDate)
      if (!claimed) {
        if (await isCelebrationUnresolved(r.id, ANNIVERSARY_ACTION, sendDate)) inFlight++
        else skipped++
        continue
      }
      if (await deliverCelebration(r.email, subject, html, text, r.id, ANNIVERSARY_ACTION, sendDate)) {
        await logAudit(null, ANNIVERSARY_ACTION, "Person", r.id)
        sent++
      } else failed++
    }
  }
  // Total-failure signal — see sendDueBirthdays.
  if (failed > 0 && sent === 0)
    logger.error(`[celebration] all ${failed} anniversary email(s) for ${pass.sendDate} failed to send — likely an SMTP outage; the in-app scheduler retries (max 3 attempts a day, plus the next day's catch-up), investigate`)
  // Only when something was attempted (AUD-6-18).
  if (sent + failed > 0) await logAudit(null, "ANNIVERSARY_EMAIL_BATCH_SENT", "Family", undefined, { window: 0, ...catchUpMeta(pass), sent, skipped, failed })
  return inFlight ? { sent, skipped, failed, inFlight } : { sent, skipped, failed }
}
