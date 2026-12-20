"use server"
import { requireRole } from "@/lib/requireRole"
import { canEdit } from "@/lib/roleGuard"
import { prisma } from "@/lib/prisma"
import { decrypt, safeDecrypt } from "@/lib/crypto"
import { logAudit } from "@/lib/audit"
import { logger } from "@/lib/logger"
import { sydneyToday } from "@/lib/dates"
import { getAnniversaryTemplate } from "@/lib/actions/settings"
import { renderAnniversaryEmail } from "@/lib/anniversaryTemplate"
import { getChurchSettings } from "@/lib/churchSettings"
import {
  upcomingAnniversaries, anniversaryYears, hasBothSpouses, ANNIVERSARY_WINDOWS,
  type AnniversaryFamily, type FamilyRoleLite,
} from "@/lib/anniversaries"
import { claimCelebrationSend, occasionSendDate, daysUntilNextOccurrence, ANNIVERSARY_ACTION } from "@/lib/celebrationClaim"
import { deliverCelebration } from "@/lib/celebrationDeliver"
import type { ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"

const COUPLE = { in: ["HEAD", "SPOUSE"] as FamilyRoleLite[] }

/** Send one anniversary email. Editors only. */
export async function sendAnniversaryEmail(familyId: number): Promise<ActionResultWithSuccess> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off

  const family = await prisma.family.findUnique({
    where: { id: familyId },
    select: {
      id: true, marriageDate: true, archivedAt: true, noGreetings: true,
      people: { where: { archivedAt: null, role: COUPLE }, select: { id: true, firstName: true, role: true, email: true, emailConsent: true } },
    },
  })
  if (!family || family.archivedAt) return { error: "Family not found" }
  if (family.noGreetings) return { error: "This family is set to receive no greetings" }
  if (!family.marriageDate) return { error: "Family has no marriage date" }

  const couple = [...family.people].sort((a, b) => (a.role === "HEAD" ? -1 : 1) - (b.role === "HEAD" ? -1 : 1))
  const coupleNames = couple.map((p) => p.firstName).join(" and ")
  const today = sydneyToday()
  const years = anniversaryYears(family.marriageDate, today)
  if (years < 1) return { error: "No anniversary email before the first wedding anniversary" }
  if (!hasBothSpouses(family.people)) return { error: "Anniversary email needs both spouses active on the family" }

  const recipients = couple
    .filter((p) => p.emailConsent && p.email)
    .map((p) => ({ id: p.id, email: safeDecrypt(p.email as string) }))
    .filter((p) => p.email && p.email !== "[decryption error]")
  if (recipients.length === 0) return { error: "No spouse with a consented email address" }

  const template = await getAnniversaryTemplate()
  const { name: churchName } = await getChurchSettings()
  const { subject, html, text } = renderAnniversaryEmail(template, { names: coupleNames, years: String(years), churchName })
  // Claim the anniversary's own day (AUD-5-48), so an early manual send is not repeated by the sweep on the day.
  const sendDate = occasionSendDate(daysUntilNextOccurrence(family.marriageDate, today), today)

  let sent = 0
  let alreadySent = 0
  for (const r of recipients) {
    // Atomic delivery reservation — shared with the daily cron sweep
    // so an admin's manual send and the automatic sweep can never double-email
    // the same spouse on the same Sydney day.
    const claimed = await claimCelebrationSend(r.id, ANNIVERSARY_ACTION, sendDate)
    if (!claimed) { alreadySent++; continue }
    // one bad address must not abort the couple; sendEmail already retries transient SMTP
    if (await deliverCelebration(r.email, subject, html, text, r.id, ANNIVERSARY_ACTION, sendDate)) {
      await logAudit(gate.actor, "ANNIVERSARY_EMAIL_SENT", "Person", r.id)
      sent++
    }
  }
  return singleSendResult(sent, alreadySent, recipients.length, coupleNames)
}

/**
 * Outcome message for one couple's anniversary send.
 * @param sent recipients emailed now
 * @param alreadySent recipients whose slot was already claimed
 * @param total consenting recipients
 * @param coupleNames the couple's first names, for the message
 * @returns the action result
 */
function singleSendResult(sent: number, alreadySent: number, total: number, coupleNames: string): ActionResultWithSuccess {
  if (sent > 0) return { success: `Anniversary email sent to ${coupleNames}` }
  if (alreadySent > 0 && alreadySent === total) {
    return { error: `Anniversary email already sent to ${coupleNames} for this anniversary` }
  }
  return { error: "Email delivery failed" }
}

/**
 * Send anniversary emails in bulk. Editors only.
 * @param windowDays page window, validated only (bulk send is due-today only)
 * @returns tallies plus `sentIds`, the family ids with at least one spouse emailed and none failed (so a client never marks a family the server excluded or skipped as sent)
 */
export async function sendAnniversaryEmailsBulk(
  windowDays: number,
): Promise<{ sent: number; skipped: number; failed: number; sentIds: number[] } | { error: string }> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("celebrations")
  if (off) return off
  if (!ANNIVERSARY_WINDOWS.includes(windowDays as (typeof ANNIVERSARY_WINDOWS)[number])) return { error: "Invalid window" }

  const rows = await prisma.family.findMany({
    where: { marriageDate: { not: null }, archivedAt: null, noGreetings: false },
    select: {
      id: true, name: true, marriageDate: true,
      people: { where: { archivedAt: null, role: COUPLE }, select: { id: true, firstName: true, role: true, email: true, emailConsent: true } },
    },
  })

  const families: AnniversaryFamily[] = rows.map((f) => ({
    id: f.id, name: f.name, marriageDate: f.marriageDate as Date,
    people: f.people.map((p) => {
      let email: string | null = null
      try { email = p.email ? decrypt(p.email) : null } catch { email = null; logger.error("[anniversary] undecryptable email skipped (run rotation/backfill)") }
      return { id: p.id, firstName: p.firstName, role: p.role as FamilyRoleLite, email, emailConsent: p.emailConsent }
    }),
  }))

  const today = sydneyToday()
  // PO-approved: bulk send is for anniversaries due today only; the window just validates the page's range.
  const due = upcomingAnniversaries(families, 0, today)
  const template = await getAnniversaryTemplate()
  const { name: churchName } = await getChurchSettings()

  let sent = 0, skipped = 0, failed = 0
  const sentIds: number[] = []
  for (const d of due) {
    let familySent = 0, familyFailed = 0
    // Claim the anniversary's own day (AUD-5-48) so a repeat press or the daily sweep doesn't email again.
    const sendDate = occasionSendDate(d.daysUntil, today)
    const { subject, html, text } = renderAnniversaryEmail(template, { names: d.coupleNames, years: String(d.yearsMarried), churchName })
    for (const r of d.recipients) {
      if (!r.emailConsent || !r.email) { skipped++; continue }
      // Atomic delivery reservation, shared with the cron sweep and
      // the single-recipient send.
      const claimed = await claimCelebrationSend(r.id, ANNIVERSARY_ACTION, sendDate)
      if (!claimed) { skipped++; continue }
      if (await deliverCelebration(r.email, subject, html, text, r.id, ANNIVERSARY_ACTION, sendDate)) {
        await logAudit(gate.actor, "ANNIVERSARY_EMAIL_SENT", "Person", r.id)
        sent++
        familySent++
      } else {
        failed++
        familyFailed++
      }
    }
    if (familySent > 0 && familyFailed === 0) sentIds.push(d.familyId)
  }
  // window: 0 = due-today only (bulk send ignores the page window; windowDays only validates the input)
  await logAudit(gate.actor, "ANNIVERSARY_EMAIL_BATCH_SENT", "Family", undefined, { window: 0, sent, skipped, failed })
  return { sent, skipped, failed, sentIds }
}
