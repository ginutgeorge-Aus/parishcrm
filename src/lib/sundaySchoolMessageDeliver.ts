import { prisma } from "@/lib/prisma"
import { decrypt } from "@/lib/crypto"
import { logger } from "@/lib/logger"
import { sendEmail, isAmbiguousDeliveryError, alertOwnerEmailFailure } from "@/lib/email"
import { getChurchSettings } from "@/lib/churchSettings"
import { escapeHtml } from "@/lib/escapeHtml"
import { DeliveryStatus, FamilyRole } from "@/lib/generated/prisma/enums"
import {
  GROUP_MESSAGE_LEASE_MS,
  MAX_CONSECUTIVE_FAILURES,
  MAX_DELIVERY_ATTEMPTS,
  RETRY_WINDOW_MS,
  isRecipientRejection,
  type DeliverCounts,
} from "@/lib/groupMessageDeliver"

/**
 * Sunday School parent email delivery (OSS-14). The same PENDING / SENT / FAILED
 * / UNKNOWN ledger machine as group email (see `groupMessageDeliver.ts` for the
 * full rules), on `SundaySchoolMessageRecipient`. Duplicated narrowly rather than
 * extracted so group-email delivery stays byte-for-byte unchanged; the limits,
 * lease and text rendering are imported from the group module so the two cannot drift.
 */

const SWEEP_MESSAGE_LIMIT = 50

type Status = "SENT" | "FAILED" | "UNKNOWN"

// One owner summary per message per 6h (own map: Sunday School and group message ids are separate sequences).
const OWNER_ALERT_INTERVAL_MS = 6 * 60 * 60 * 1000
const lastOwnerAlert = new Map<number, number>()

/**
 * Throttle the owner alert so a message stuck in an outage mails the owner once per interval, not per sweep.
 * @param messageId SundaySchoolMessage id
 * @param now current epoch ms
 */
function shouldAlertOwner(messageId: number, now: number = Date.now()): boolean {
  const last = lastOwnerAlert.get(messageId)
  if (last !== undefined && now - last < OWNER_ALERT_INTERVAL_MS) return false
  for (const [id, at] of lastOwnerAlert) if (now - at >= OWNER_ALERT_INTERVAL_MS) lastOwnerAlert.delete(id)
  lastOwnerAlert.set(messageId, now)
  return true
}

/** Test-only: forget which messages the owner was already alerted about. */
export function __resetSsOwnerAlertThrottle(): void {
  lastOwnerAlert.clear()
}

/**
 * Prisma filter for recipients a pass must look at: queued, retryable FAILED,
 * and PENDING rows whose lease went stale (closed as UNKNOWN, never resent).
 * @param now current instant
 */
function openRecipientWhere(now: Date) {
  const staleBefore = new Date(now.getTime() - GROUP_MESSAGE_LEASE_MS)
  return {
    OR: [
      { status: DeliveryStatus.FAILED, attempts: { lt: MAX_DELIVERY_ATTEMPTS } },
      { status: DeliveryStatus.PENDING, OR: [{ claimedAt: null }, { claimedAt: { lt: staleBefore } }] },
    ],
  }
}

/**
 * Atomically take the right to send to one recipient (see claimGroupRecipient).
 * A stale PENDING claim is closed as UNKNOWN first and never matches.
 * @param id SundaySchoolMessageRecipient id
 * @returns true if this caller won the claim and must send
 */
export async function claimSsRecipient(id: number): Promise<boolean> {
  return (await claimSs(id)) !== null
}

/**
 * Claim with the claim's own timestamp, which fences later writes (the outage refund) to this claim.
 * @param id SundaySchoolMessageRecipient id
 * @returns the claim's `claimedAt` when this caller won it, otherwise null
 */
async function claimSs(id: number): Promise<Date | null> {
  const at = new Date()
  const staleBefore = new Date(at.getTime() - GROUP_MESSAGE_LEASE_MS)
  await prisma.sundaySchoolMessageRecipient.updateMany({
    where: { id, status: DeliveryStatus.PENDING, claimedAt: { lt: staleBefore } },
    data: { status: DeliveryStatus.UNKNOWN },
  })
  const r = await prisma.sundaySchoolMessageRecipient.updateMany({
    where: {
      id,
      OR: [
        { status: DeliveryStatus.FAILED, attempts: { lt: MAX_DELIVERY_ATTEMPTS } },
        { status: DeliveryStatus.PENDING, claimedAt: null },
      ],
    },
    data: { status: DeliveryStatus.PENDING, claimedAt: at, attempts: { increment: 1 } },
  })
  return r.count > 0 ? at : null
}

/**
 * Record a claimed recipient's final outcome.
 * @param id SundaySchoolMessageRecipient id
 * @param status SENT, FAILED (retryable) or UNKNOWN (terminal)
 */
async function resolveSsRecipient(id: number, status: Status): Promise<void> {
  await prisma.sundaySchoolMessageRecipient.update({ where: { id }, data: { status } })
}

/**
 * Wrap the plain text for the HTML alternative (escaped, line breaks kept).
 * @param text the plain-text body
 */
function textToHtml(text: string): string {
  return `<div style="white-space:pre-wrap;font-family:sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text)}</div>`
}

type MessageCtx = { subject: string; body: string; className: string; churchName: string; contactEmail?: string }

/**
 * Render the plain-text body: greeting, the sender's text, a class and church signature and,
 * when the church has a contact address, an opt-out line pointing to it (same pattern as group email).
 * @param firstName recipient's given name
 * @param body the message text
 * @param className the class name
 * @param churchName church name from settings
 * @param contactEmail church contact address (the reply-to); when set, an opt-out line points to it
 */
export function renderSsMessageText(firstName: string, body: string, className: string, churchName: string, contactEmail?: string): string {
  const optOut = contactEmail
    ? `\n\nYou receive this because your child is in ${className}. To stop these emails, reply to this message or write to ${contactEmail}.`
    : ""
  return `Hello ${firstName},\n\n${body.trim()}\n\n—\n${className}\n${churchName}${optOut}`
}

/**
 * Reduce a send error to a category safe for the owner email. Nodemailer appends the SMTP
 * response (which can echo a parent's address) to `message`, so only the code, SMTP response code,
 * HTTP status (Resend) and name pass.
 * @param err the thrown send error
 */
function sanitizeSendError(err: unknown): Error {
  const e = (typeof err === "object" && err !== null ? err : {}) as { code?: unknown; responseCode?: unknown; status?: unknown; name?: unknown }
  // Nodemailer codes are upper case (EAUTH); Resend's are lower case (validation_error).
  const code = typeof e.code === "string" && /^\w{1,40}$/.test(e.code) ? e.code : null
  const smtp = typeof e.responseCode === "number" ? ` (SMTP ${e.responseCode})` : ""
  const http = typeof e.status === "number" && Number.isInteger(e.status) ? ` (HTTP ${e.status})` : ""
  const name = typeof e.name === "string" && /^\w{1,40}$/.test(e.name) ? e.name : "Error"
  return new Error(`Send failed: ${code ?? name}${smtp}${http}`)
}

/**
 * Send to one already-claimed parent and durably resolve it. A parent who is no
 * longer mailable (archived, opted out, address gone, no longer HEAD/SPOUSE) is
 * closed as a terminal FAILED without sending.
 * @param recipientId the ledger row
 * @param claimedAt this pass's claim timestamp; fences the FAILED retry write so it cannot overwrite a later pass's outcome
 * @param personId the parent
 * @param ctx message text and names
 * @param onError called with each send error, so the pass can report one owner alert
 * @returns the outcome; "SKIPPED" when the parent is no longer mailable; "REJECTED" when the mail server permanently
 *   refused this one address (terminal FAILED, not an outage signal)
 */
async function sendClaimed(recipientId: number, claimedAt: Date, personId: number, ctx: MessageCtx, onError: (err: unknown) => void): Promise<Status | "SKIPPED" | "REJECTED"> {
  const target = await loadMailTarget(recipientId, personId)
  if (target === "FAILED") return "FAILED"
  if (target === null) {
    // Terminal: burn the remaining attempts so the sweep never picks it up again.
    await closeSsRecipientTerminal(recipientId)
    return "SKIPPED"
  }
  const text = renderSsMessageText(target.firstName, ctx.body, ctx.className, ctx.churchName, ctx.contactEmail)
  try {
    await sendEmail(target.to, ctx.subject, textToHtml(text), text, undefined, { alertOwner: false, replyTo: ctx.contactEmail })
  } catch (err) {
    return recordSendFailure(recipientId, claimedAt, err, onError)
  }
  try {
    await resolveSsRecipient(recipientId, "SENT")
  } catch {
    // If this write fails too the row stays PENDING; its lease expires and the next claim closes it as UNKNOWN.
    await resolveSsRecipient(recipientId, "UNKNOWN").catch(() => {})
    logger.error(`[ssMessage] recipient ${recipientId} delivered but could not record SENT — marked UNKNOWN to prevent resend`)
    return "UNKNOWN"
  }
  return "SENT"
}

/**
 * Close a recipient as a terminal FAILED (all attempts burned) so the sweep never retries it.
 * @param recipientId the ledger row
 */
async function closeSsRecipientTerminal(recipientId: number): Promise<void> {
  await prisma.sundaySchoolMessageRecipient.update({ where: { id: recipientId }, data: { status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS } })
}

/**
 * Look up the parent and decide whether they can still be mailed.
 * @param recipientId the ledger row (released as retryable FAILED if the lookup throws)
 * @param personId the parent
 * @returns the name and decrypted address; null when no longer mailable (archived, opted out, no usable address,
 *   not HEAD/SPOUSE); "FAILED" when the lookup itself failed and the claim was released
 */
async function loadMailTarget(recipientId: number, personId: number): Promise<{ firstName: string; to: string } | null | "FAILED"> {
  let person
  try {
    person = await prisma.person.findUnique({
      where: { id: personId },
      select: { firstName: true, email: true, emailConsent: true, archivedAt: true, role: true },
    })
  } catch {
    // Nothing was sent yet: release the claim as retryable FAILED.
    await resolveSsRecipient(recipientId, "FAILED").catch(() => {})
    logger.error(`[ssMessage] recipient ${recipientId} lookup failed before send — left retryable`)
    return "FAILED"
  }
  let to: string | null = null
  try {
    to = person?.email ? decrypt(person.email).trim() : null
  } catch {
    logger.error("[ssMessage] recipient email undecryptable — skipped (run rotation/backfill)")
  }
  const isParent = person?.role === FamilyRole.HEAD || person?.role === FamilyRole.SPOUSE
  if (!person || person.archivedAt || !person.emailConsent || !to || !isParent) return null
  return { firstName: person.firstName, to }
}

/**
 * Record the outcome of a send that threw.
 * @param recipientId the ledger row
 * @param claimedAt this pass's claim timestamp; fences the FAILED retry write
 * @param err the send error
 * @param onError called with each non-rejection error, so the pass can report one owner alert
 * @returns "REJECTED" when the server permanently refused this address; otherwise the recorded status
 */
async function recordSendFailure(recipientId: number, claimedAt: Date, err: unknown, onError: (err: unknown) => void): Promise<Status | "REJECTED"> {
  if (isRecipientRejection(err)) {
    // A reachable server refused this address for good: terminal, and proof the transport is up.
    await closeSsRecipientTerminal(recipientId)
    return "REJECTED"
  }
  onError(err)
  const status: Status = isAmbiguousDeliveryError(err) ? "UNKNOWN" : "FAILED"
  try {
    await resolveSsRecipient(recipientId, status)
  } catch (writeErr) {
    // A failed terminal write would leave the row PENDING until its lease lapsed, then UNKNOWN. Nothing was
    // delivered on a clean failure, so retry the write once; an ambiguous send must stay unresent either way.
    logger.error(`[ssMessage] recipient ${recipientId} could not record ${status} (${writeErr instanceof Error ? writeErr.name : "error"})`)
    // Fenced to this claim: a row since re-claimed by another pass keeps its newer claimedAt and does not match.
    if (status === "FAILED") await prisma.sundaySchoolMessageRecipient.updateMany({ where: { id: recipientId, claimedAt }, data: { status: "FAILED" } }).catch(() => {})
  }
  return status
}

/**
 * Deliver every sendable recipient of one Sunday School message. Safe to run
 * concurrently (the claim is the atomic decision). Never logs an address. Recipients with
 * the fewest attempts go first. Stops after MAX_CONSECUTIVE_FAILURES transient failures in a row (SMTP down):
 * a permanently rejected address never counts, and an aborted pass gives back the attempts that streak used,
 * so a short outage cannot burn the same recipients' retries.
 * @param messageId SundaySchoolMessage id
 * @returns outcome counts (`aborted` when it stopped early)
 */
export async function deliverSsMessage(messageId: number): Promise<DeliverCounts & { aborted?: boolean }> {
  const counts: DeliverCounts & { aborted?: boolean } = { sent: 0, failed: 0, unknown: 0, inFlight: 0 }
  let streak = 0
  let streakClaims: { id: number; claimedAt: Date }[] = []
  let firstSendError: unknown
  let sawAmbiguous = false
  const onError = (err: unknown) => { firstSendError ??= err; if (isAmbiguousDeliveryError(err)) sawAmbiguous = true }
  const ctx = await loadMessageCtx(messageId)
  if (!ctx) return counts

  const open = await prisma.sundaySchoolMessageRecipient.findMany({
    where: { messageId, ...openRecipientWhere(new Date()) },
    select: { id: true, personId: true, status: true, claimedAt: true },
    // Fewest attempts first: recipients an earlier outage pass already tried go last, so passes rotate through the list.
    orderBy: [{ attempts: "asc" }, { id: "asc" }],
  })
  const staleBefore = new Date(Date.now() - GROUP_MESSAGE_LEASE_MS)
  for (const r of open) {
    const claimedAt = await claimSs(r.id)
    if (!claimedAt) {
      if (r.status === "PENDING" && r.claimedAt && r.claimedAt < staleBefore) counts.unknown++
      else counts.inFlight++
      continue
    }
    const outcome = await sendClaimed(r.id, claimedAt, r.personId, ctx, onError)
    tallyOutcome(counts, outcome)
    // Only a transient failure counts toward the outage streak. A skipped (no longer mailable) or permanently
    // rejected recipient says nothing about SMTP health: skipped leaves the streak alone, rejected proves the server is up.
    if (outcome === "FAILED") { streak++; streakClaims.push({ id: r.id, claimedAt }) }
    else if (outcome !== "SKIPPED") { streak = 0; streakClaims = [] }
    if (streak >= MAX_CONSECUTIVE_FAILURES) { counts.aborted = true; break }
  }
  if (counts.aborted && streakClaims.length > 0) await refundOutageAttempts(streakClaims)
  if (firstSendError !== undefined) {
    // One alert per pass, never per recipient. Counts only, never an address.
    const summary = `Sunday School email "${ctx.subject}" (${ctx.className}): ${counts.failed} failed, ${counts.unknown} unknown${counts.aborted ? ", pass stopped early" : ""}`
    if (shouldAlertOwner(messageId)) await alertOwnerEmailFailure(summary, sanitizeSendError(firstSendError), sawAmbiguous).catch(() => {})
  }
  return counts
}

/**
 * Load and decrypt a message and its sending context.
 * @param messageId SundaySchoolMessage id
 * @returns the context, or null when the message no longer exists
 * @throws when the text cannot be decrypted, so the sweep and cron report the failure (the owner is alerted, throttled)
 */
async function loadMessageCtx(messageId: number): Promise<MessageCtx | null> {
  const msg = await prisma.sundaySchoolMessage.findUnique({
    where: { id: messageId },
    select: { subject: true, body: true, class: { select: { name: true } } },
  })
  if (!msg) return null
  const { name: churchName, email: contactEmail } = await getChurchSettings()
  let body: string
  let subject: string
  try {
    body = decrypt(msg.body)
    // Subject is encrypted since the encrypt-subject change; an older plaintext row passes through decrypt unchanged.
    subject = decrypt(msg.subject)
  } catch {
    logger.error(`[ssMessage] message ${messageId} text undecryptable — not sent (run rotation/backfill)`)
    // Throw so the sweep and cron report the failure instead of a clean run, and tell the owner (throttled).
    const cause = new Error(`Sunday School message ${messageId} text could not be decrypted`)
    if (shouldAlertOwner(messageId)) await alertOwnerEmailFailure(`Sunday School email (message ${messageId}): text undecryptable, nothing sent`, cause).catch(() => {})
    throw cause
  }
  return { subject, body, className: msg.class.name, churchName, contactEmail: contactEmail?.trim() || undefined }
}

/**
 * Count one recipient outcome (SENT, UNKNOWN; everything else is a failure).
 * @param counts the pass counters, mutated
 * @param outcome the recipient's outcome
 */
function tallyOutcome(counts: DeliverCounts, outcome: Status | "SKIPPED" | "REJECTED"): void {
  if (outcome === "SENT") counts.sent++
  else if (outcome === "UNKNOWN") counts.unknown++
  else counts.failed++
}

/**
 * Outage: give back the attempt the streak's failures used. Fenced to each failure's own claim (claimedAt), so a row a
 * concurrent pass has since re-claimed or failed again is not decremented past what this pass consumed.
 * Best-effort; a lost refund only costs an attempt.
 * @param streakClaims the failed claims of the aborted streak
 */
async function refundOutageAttempts(streakClaims: { id: number; claimedAt: Date }[]): Promise<void> {
  await prisma.sundaySchoolMessageRecipient.updateMany({
    where: { OR: streakClaims.map((c) => ({ id: c.id, claimedAt: c.claimedAt, status: DeliveryStatus.FAILED, attempts: { gt: 0 } })) },
    data: { attempts: { decrement: 1 } },
  }).catch(() => logger.error("[ssMessage] outage attempt refund failed — attempts stay consumed"))
}

/**
 * Close recipients of messages older than the retry window that never reached a
 * terminal state (the sweep no longer retries them, so they would read "Queued"
 * forever). A row never claimed was never sent: FAILED with attempts burned. A
 * claim that outlived its lease may have reached the mail server: UNKNOWN.
 * @param now current instant
 * @returns number of recipients closed
 */
export async function closeStaleSsRecipients(now: Date): Promise<number> {
  const oldMessage = { createdAt: { lt: new Date(now.getTime() - RETRY_WINDOW_MS) } }
  const neverSent = await prisma.sundaySchoolMessageRecipient.updateMany({
    where: { status: DeliveryStatus.PENDING, claimedAt: null, message: oldMessage },
    data: { status: DeliveryStatus.FAILED, attempts: MAX_DELIVERY_ATTEMPTS },
  })
  const staleClaim = await prisma.sundaySchoolMessageRecipient.updateMany({
    where: { status: DeliveryStatus.PENDING, claimedAt: { lt: new Date(now.getTime() - GROUP_MESSAGE_LEASE_MS) }, message: oldMessage },
    data: { status: DeliveryStatus.UNKNOWN },
  })
  const closed = neverSent.count + staleClaim.count
  if (closed > 0) {
    logger.info(`[ssMessage] sweep: closed ${closed} stale recipient(s) (${neverSent.count} never sent -> FAILED, ${staleClaim.count} stale claim -> UNKNOWN)`)
  }
  return closed
}

/**
 * Scheduler job: close out recipients of messages past the retry window, then
 * retry recent Sunday School messages that still have queued or failed recipients.
 * One message that throws (e.g. an undecryptable body) is logged and skipped, so it
 * cannot starve the rest; the sweep then throws after the loop so the failure is reported.
 * @param now current instant
 * @returns summed counts (numbers only, so the scheduler log never carries PII)
 */
export async function runSsMessageSweep(now: Date): Promise<DeliverCounts & { messages: number; closed: number }> {
  const total: DeliverCounts & { messages: number; closed: number } = { sent: 0, failed: 0, unknown: 0, inFlight: 0, messages: 0, closed: 0 }
  total.closed = await closeStaleSsRecipients(now)
  const messages = await prisma.sundaySchoolMessage.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - RETRY_WINDOW_MS) },
      recipients: { some: openRecipientWhere(now) },
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: SWEEP_MESSAGE_LIMIT,
  })
  let errors = 0
  for (const m of messages) {
    let c: Awaited<ReturnType<typeof deliverSsMessage>>
    try {
      c = await deliverSsMessage(m.id)
    } catch (err) {
      errors++
      logger.error(`[ssMessage] sweep: delivery of message ${m.id} threw — skipped (${err instanceof Error ? err.name : "error"})`)
      continue
    }
    total.sent += c.sent; total.failed += c.failed; total.unknown += c.unknown; total.inFlight += c.inFlight
    total.messages++
    if (c.aborted) break
  }
  // The other messages were still tried; now surface the failure so the cron route and scheduler do not report success.
  if (errors > 0) throw new Error(`Sunday School message sweep: ${errors} message(s) failed to deliver`)
  return total
}
