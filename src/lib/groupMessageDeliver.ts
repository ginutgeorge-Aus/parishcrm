import { prisma } from "@/lib/prisma"
import { DeliveryStatus } from "@/lib/generated/prisma/enums"
import { decrypt } from "@/lib/crypto"
import { logger } from "@/lib/logger"
import { sendEmail, isAmbiguousDeliveryError, alertOwnerEmailFailure } from "@/lib/email"
import { getChurchSettings, getChurchContactEmail } from "@/lib/churchSettings"
import { escapeHtml } from "@/lib/escapeHtml"

/**
 * Group-email delivery (#303). Same PENDING / SENT / FAILED / UNKNOWN machine as
 * the celebration sends (`celebrationClaim.ts` / `celebrationDeliver.ts`), but the
 * ledger row exists from the moment the message is queued, so the claim is an
 * atomic `updateMany` on that row instead of an insert:
 *  - clean pre-delivery failure -> FAILED (retryable, up to MAX_DELIVERY_ATTEMPTS);
 *  - ambiguous post-submission error, or a delivery whose SENT write failed
 *    -> UNKNOWN (terminal, never reclaimed);
 *  - a PENDING claim that outlives its lease (crash mid-send, or a terminal write
 *    that failed) is closed as UNKNOWN, never re-sent: the mail may have gone out.
 */

/** Tries per recipient (the first send counts as one). */
export const MAX_DELIVERY_ATTEMPTS = 3
/** A PENDING claim older than this is treated as abandoned (crash mid-send) and closed as UNKNOWN (never re-sent). */
export const GROUP_MESSAGE_LEASE_MS = 10 * 60 * 1000
/** The sweep only retries messages queued within this window. */
export const RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const SWEEP_MESSAGE_LIMIT = 50

/** Outcome tally of a delivery pass. `inFlight` counts recipients another pass holds. */
export type DeliverCounts = { sent: number; failed: number; unknown: number; inFlight: number }

/** Consecutive clean failures after which a pass stops (SMTP is down), leaving the rest queued for the next sweep. */
export const MAX_CONSECUTIVE_FAILURES = 3

type Status = Exclude<DeliveryStatus, typeof DeliveryStatus.PENDING>

/**
 * Prisma filter for recipients a pass must look at: queued rows, retryable FAILED
 * rows with attempts left, and PENDING rows whose lease went stale (so they can be
 * closed as UNKNOWN even when every attempt is used).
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
 * Atomically take the right to send to one recipient. Wins only for a queued
 * (never-claimed) PENDING row or a FAILED row with attempts left. SENT / UNKNOWN
 * rows and a fresh in-flight claim never match. A PENDING row whose lease went
 * stale already had a send attempt that may have reached the mail server (crash
 * mid-send, or its terminal write failed), so it is closed as UNKNOWN and never
 * resent. `claimedAt` is the real claim time (not the pass start), so a long pass
 * never makes its own live claims look stale to a concurrent drain.
 * @param id GroupMessageRecipient id
 * @returns true if this caller won the claim and must send
 */
export async function claimGroupRecipient(id: number): Promise<boolean> {
  const at = new Date()
  const staleBefore = new Date(at.getTime() - GROUP_MESSAGE_LEASE_MS)
  await prisma.groupMessageRecipient.updateMany({
    where: { id, status: DeliveryStatus.PENDING, claimedAt: { lt: staleBefore } },
    data: { status: DeliveryStatus.UNKNOWN },
  })
  const r = await prisma.groupMessageRecipient.updateMany({
    where: {
      id,
      OR: [
        { status: DeliveryStatus.FAILED, attempts: { lt: MAX_DELIVERY_ATTEMPTS } },
        { status: DeliveryStatus.PENDING, claimedAt: null },
      ],
    },
    data: { status: DeliveryStatus.PENDING, claimedAt: at, attempts: { increment: 1 } },
  })
  return r.count > 0
}

/**
 * Record a claimed recipient's final outcome.
 * @param id GroupMessageRecipient id
 * @param status SENT, FAILED (retryable) or UNKNOWN (terminal)
 */
export async function resolveGroupRecipient(id: number, status: Status): Promise<void> {
  await prisma.groupMessageRecipient.update({ where: { id }, data: { status } })
}

// A message that keeps aborting on a real outage is retried every sweep; alert the owner at most
// once per window per message instead of once per sweep. Process-local, like the in-process scheduler.
const OWNER_ALERT_INTERVAL_MS = 6 * 60 * 60 * 1000
const lastOwnerAlert = new Map<number, number>()

/**
 * Atomically reserve the alert window for a message (check and set in one synchronous step, so concurrent passes
 * cannot both win). `force` (an UNKNOWN outcome: a human must check before resending) always wins but still
 * records the window. Returns the reservation, or null when the message was already alerted within the window.
 * Release it with `releaseOwnerAlert` if the alert was not actually sent.
 */
function reserveOwnerAlert(messageId: number, force: boolean, now: number = Date.now()): { at: number; prev: number | undefined } | null {
  const prev = lastOwnerAlert.get(messageId)
  if (!force && prev !== undefined && now - prev < OWNER_ALERT_INTERVAL_MS) return null
  for (const [id, at] of lastOwnerAlert) if (now - at >= OWNER_ALERT_INTERVAL_MS) lastOwnerAlert.delete(id)
  lastOwnerAlert.set(messageId, now)
  return { at: now, prev }
}

/** Undo a reservation after a failed alert send, unless a later reservation has replaced it. */
function releaseOwnerAlert(messageId: number, r: { at: number; prev: number | undefined }): void {
  if (lastOwnerAlert.get(messageId) !== r.at) return
  if (r.prev === undefined) lastOwnerAlert.delete(messageId)
  else lastOwnerAlert.set(messageId, r.prev)
}

/** Test-only: forget which messages the owner was already alerted about. */
export function __resetOwnerAlertThrottle(): void {
  lastOwnerAlert.clear()
}

/**
 * Render the plain-text body: greeting, the sender's text, and a branding signature.
 * The shared email chokepoint appends the admin-configured footer.
 * @param firstName recipient's given name
 * @param body the message text
 * @param groupName the group's name
 * @param churchName church name from settings
 * @param contactEmail church contact address an admin saved explicitly (never the SMTP sender fallback); when set, an opt-out line points to it. Replies are not processed automatically: the office turns consent off by hand.
 */
export function renderGroupMessageText(firstName: string, body: string, groupName: string, churchName: string, contactEmail?: string): string {
  const optOut = contactEmail
    ? `\n\nYou receive this because you are a member of ${groupName}. To stop group emails, write to ${contactEmail}.`
    : ""
  return `Hello ${firstName},\n\n${body.trim()}\n\n—\n${groupName}\n${churchName}${optOut}`
}

/**
 * Wrap the plain text for the HTML alternative (escaped, line breaks kept).
 * @param text the plain-text body
 */
function textToHtml(text: string): string {
  return `<div style="white-space:pre-wrap;font-family:sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text)}</div>`
}

/**
 * True when the mail server reachably and permanently rejected this one recipient (SMTP 5xx at RCPT TO, nodemailer EENVELOPE without a 4xx code,
 * or a Resend 422 validation error). Proves the transport is up, so it must not count toward the outage streak.
 * @param err the send error
 * @returns whether the failure is specific to the recipient, not an outage
 */
export function isRecipientRejection(err: unknown): boolean {
  const e = err as { code?: unknown; command?: unknown; responseCode?: unknown; name?: unknown; status?: unknown } | null
  if (!e || typeof e !== "object") return false
  // A 4xx reply is temporary (greylisting, mailbox busy): not a recipient fault, so it stays outage-like.
  const temporary = typeof e.responseCode === "number" && e.responseCode < 500
  if (e.code === "EENVELOPE") return !temporary
  if (e.command === "RCPT TO" && typeof e.responseCode === "number") return !temporary
  return e.name === "ResendError" && e.status === 422
}

type MessageCtx = { groupId: number; subject: string; body: string; groupName: string; churchName: string; contactEmail?: string }

/** Recipients claimed and sent at once within a pass (bounded so a big group does not open a flood of SMTP connections). */
export const SEND_CONCURRENCY = 3

/** The person fields `sendClaimed` needs, batch-loaded per chunk. */
type MailablePerson = {
  id: number
  firstName: string
  email: string | null
  emailConsent: boolean
  archivedAt: Date | null
  groupMemberships: { id: number }[]
}

/**
 * Send to one already-claimed recipient and durably resolve it. A person who
 * left the group's mailing set since queueing (removed from the group, group archived, person archived, opted out, address gone)
 * is closed as a terminal FAILED without sending. Sends bypass the per-send owner
 * alert (`alertOwner: false`): one dead SMTP must not mail the owner once per
 * recipient; `deliverGroupMessage` sends one summary alert per pass instead.
 * @param recipientId GroupMessageRecipient id
 * @param person the recipient's person row (batch-loaded per chunk), or undefined when it no longer exists
 * @param ctx message-level context
 * @param onError receives the send error, whether it was ambiguous (for the pass's single owner alert) and the recipient id
 * @returns the outcome, or "SKIPPED" when the person is no longer mailable
 */
async function sendClaimed(
  recipientId: number, person: MailablePerson | undefined, ctx: MessageCtx, onError: (err: unknown, ambiguous: boolean, recipientId: number) => void,
): Promise<Status | "SKIPPED"> {
  let to: string | null = null
  try {
    to = person?.email ? decrypt(person.email).trim() : null
  } catch {
    logger.error("[groupMessage] recipient email undecryptable — skipped (run rotation/backfill)")
  }
  if (!person || person.archivedAt || !person.emailConsent || !to || person.groupMemberships.length === 0) {
    // Terminal: burn the remaining attempts so the sweep never picks it up again.
    try {
      await prisma.groupMessageRecipient.update({ where: { id: recipientId }, data: { status: DeliveryStatus.FAILED, attempts: MAX_DELIVERY_ATTEMPTS } })
    } catch (err) {
      // Nothing was sent: release the claim as retryable FAILED so it is not later closed as an Unconfirmed (UNKNOWN) delivery, then stop the pass.
      await resolveGroupRecipient(recipientId, DeliveryStatus.FAILED).catch(() => {})
      throw err
    }
    return "SKIPPED"
  }
  const text = renderGroupMessageText(person.firstName, ctx.body, ctx.groupName, ctx.churchName, ctx.contactEmail)
  try {
    await sendEmail(to, ctx.subject, textToHtml(text), text, undefined, { alertOwner: false, replyTo: ctx.contactEmail })
  } catch (err) {
    const ambiguous = isAmbiguousDeliveryError(err)
    onError(err, ambiguous, recipientId)
    const status: Status = ambiguous ? DeliveryStatus.UNKNOWN : DeliveryStatus.FAILED
    await resolveGroupRecipient(recipientId, status)
    return status
  }
  try {
    await resolveGroupRecipient(recipientId, DeliveryStatus.SENT)
  } catch {
    // If this write fails too the row stays PENDING; its lease expires and the next claim closes it as UNKNOWN (never resent).
    await resolveGroupRecipient(recipientId, DeliveryStatus.UNKNOWN).catch(() => {})
    logger.error(`[groupMessage] recipient ${recipientId} delivered but could not record SENT — marked UNKNOWN to prevent resend`)
    return DeliveryStatus.UNKNOWN
  }
  return DeliveryStatus.SENT
}

/**
 * Load the person fields `sendClaimed` needs for a set of person ids, in one query.
 * Called per chunk (not once per pass) so an opt-out, removal or archive during a
 * long pass is seen before that person's send.
 * @param ids person ids
 * @param groupId the message's group (membership must still be live)
 * @returns persons keyed by id
 */
async function loadMailable(ids: number[], groupId: number): Promise<Map<number, MailablePerson>> {
  const people = await prisma.person.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, firstName: true, email: true, emailConsent: true, archivedAt: true,
      // Still a member of a live group? Membership can change between queueing and sending.
      groupMemberships: { where: { groupId, group: { archivedAt: null } }, select: { id: true } },
    },
  })
  return new Map(people.map((p) => [p.id, p]))
}

/**
 * Deliver every sendable recipient of one message: queued or retryable FAILED
 * (an abandoned PENDING claim is closed as UNKNOWN, not resent). Safe to run
 * concurrently (the claim is the atomic decision). Never logs an address.
 * Recipients are sent SEND_CONCURRENCY at a time; every send in a chunk settles
 * before the pass moves on, even when one of them throws. Stops after
 * MAX_CONSECUTIVE_FAILURES clean failures in a row (SMTP down), leaving the rest
 * queued for the next sweep. Any failed or unknown send raises one owner alert
 * for the whole pass.
 * @param messageId GroupMessage id
 * @returns outcome counts (`aborted` when it stopped early)
 */
export async function deliverGroupMessage(messageId: number): Promise<DeliverCounts & { aborted?: boolean }> {
  const counts: DeliverCounts & { aborted?: boolean } = { sent: 0, failed: 0, unknown: 0, inFlight: 0 }
  let streak = 0
  // Recipients behind the current failure streak; snapshotted into refundIds when the streak crosses the abort threshold.
  let streakIds: number[] = []
  let refundIds: number[] = []
  // Recipients the server reachably rejected (bad address): their failure is theirs, not an outage.
  const rejectedIds = new Set<number>()
  const msg = await prisma.groupMessage.findUnique({
    where: { id: messageId },
    select: { groupId: true, subject: true, body: true, group: { select: { name: true } } },
  })
  if (!msg) return counts
  const { name: churchName } = await getChurchSettings()
  const contactEmail = await getChurchContactEmail()
  const ctx: MessageCtx = { groupId: msg.groupId, subject: msg.subject, body: decrypt(msg.body), groupName: msg.group.name, churchName, contactEmail: contactEmail?.trim() || undefined }

  const open = await prisma.groupMessageRecipient.findMany({
    where: { messageId, ...openRecipientWhere(new Date()) },
    select: { id: true, personId: true, status: true, claimedAt: true },
    orderBy: { id: "asc" },
  })
  const staleBefore = new Date(Date.now() - GROUP_MESSAGE_LEASE_MS)
  let firstSendError: unknown
  // Set at send time (before the status write), so an ambiguous error keeps its "check before resending" warning even if the write then fails.
  let sawAmbiguous = false
  const onError = (err: unknown, ambiguous: boolean, recipientId: number) => {
    firstSendError ??= err
    if (ambiguous) sawAmbiguous = true
    if (isRecipientRejection(err)) rejectedIds.add(recipientId)
  }
  let crossed = false
  let thrown: { reason: unknown } | undefined
  for (let i = 0; i < open.length; i += SEND_CONCURRENCY) {
    const chunk = open.slice(i, i + SEND_CONCURRENCY)
    // One query per chunk (not per recipient), fresh so a mid-pass opt-out is honoured. Runs before this chunk's claims.
    let byId: Awaited<ReturnType<typeof loadMailable>>
    try {
      byId = await loadMailable(chunk.map((r) => r.personId), ctx.groupId)
    } catch (err) {
      // Stop here, but still raise the pass-level owner alert for earlier chunks' failures below.
      thrown ??= { reason: err }
      break
    }
    const settled = await Promise.allSettled(chunk.map(async (r) => {
      if (!(await claimGroupRecipient(r.id))) {
        // A stale PENDING claim was just closed as UNKNOWN by the claim; only a live claim elsewhere is in flight.
        return r.status === DeliveryStatus.PENDING && r.claimedAt && r.claimedAt < staleBefore ? "STALE" as const : "INFLIGHT" as const
      }
      return sendClaimed(r.id, byId.get(r.personId), ctx, onError)
    }))
    for (const [idx, s] of settled.entries()) {
      if (s.status === "rejected") { thrown ??= { reason: s.reason }; continue }
      const outcome = s.value
      if (outcome === "STALE") { counts.unknown++; continue }
      if (outcome === "INFLIGHT") { counts.inFlight++; continue }
      if (outcome === DeliveryStatus.SENT) counts.sent++
      else if (outcome === DeliveryStatus.UNKNOWN) { counts.unknown++; sawAmbiguous = true } // a send happened (ambiguous error or unrecorded SENT)
      else counts.failed++
      // Only a real send failure counts toward the streak (a skipped, no-longer-mailable person is not an SMTP problem).
      // A recipient rejection proves the server is up, so it resets the streak like a SENT: a few dead addresses at
      // the head of the queue must not abort (and, with the refund, re-abort) every pass.
      const outageFail = outcome === DeliveryStatus.FAILED && !rejectedIds.has(chunk[idx].id)
      if (outageFail) { streak++; streakIds.push(chunk[idx].id) }
      else if (outcome !== "SKIPPED") { streak = 0; streakIds = [] }
      // Record the crossing here: a later SENT in the same chunk resets the streak before the post-chunk check.
      // Snapshot the streak now so that reset cannot drop the failures that caused the abort from the refund.
      if (streak >= MAX_CONSECUTIVE_FAILURES && !crossed) { crossed = true; refundIds = [...streakIds] }
    }
    // A DB error (claim or terminal write) stops the pass only after its siblings settled and were tallied.
    if (thrown) break
    if (crossed) { counts.aborted = true; break }
  }
  if (counts.aborted && refundIds.length > 0) {
    // The pass stopped on an outage: give back the attempt those failures used, so repeated outage passes do not
    // permanently fail the same first recipients. Best-effort; a lost refund only costs an attempt.
    await prisma.groupMessageRecipient.updateMany({
      where: { id: { in: refundIds }, status: DeliveryStatus.FAILED, attempts: { gt: 0 } },
      data: { attempts: { decrement: 1 } },
    }).catch((err) => logger.error("[groupMessage] outage attempt refund failed — attempts stay consumed", { error: err instanceof Error ? err.message : String(err) }))
  }
  // An UNKNOWN-only pass (SENT write failed after a successful send) has no send error but still needs the alert.
  if (firstSendError !== undefined || sawAmbiguous) {
    // One alert per pass, never per recipient. Counts only, never an address.
    const summary = `Group email "${ctx.subject}" (${ctx.groupName}): ${counts.failed} failed, ${counts.unknown} unknown${counts.aborted ? ", pass stopped early" : ""}`
    const cause = firstSendError ?? new Error("a recipient was sent the email but its delivery status could not be recorded")
    // An UNKNOWN outcome (mail may have gone out) always alerts: a human must check before resending, so the
    // throttle must not hide it. The window is reserved before the await (concurrent passes cannot double-alert)
    // and released if the alert did not go out.
    const reservation = reserveOwnerAlert(messageId, sawAmbiguous)
    if (reservation) {
      let delivered = false
      try {
        delivered = await alertOwnerEmailFailure(summary, cause, sawAmbiguous)
      } finally {
        if (!delivered) releaseOwnerAlert(messageId, reservation)
      }
    }
  }
  if (thrown) throw thrown.reason
  return counts
}

/**
 * Close recipients of messages older than the retry window that never reached a
 * terminal state. The sweep no longer retries them, so without this they would
 * read "Queued" forever. A row never claimed was never sent, so it closes as
 * FAILED (attempts burned, so nothing retries it). A claim that outlived its lease
 * may have reached the mail server, so it closes as UNKNOWN (never resent).
 * @param now current instant
 * @returns number of recipients closed
 */
export async function closeStaleRecipients(now: Date): Promise<number> {
  const oldMessage = { createdAt: { lt: new Date(now.getTime() - RETRY_WINDOW_MS) } }
  const neverSent = await prisma.groupMessageRecipient.updateMany({
    where: { status: DeliveryStatus.PENDING, claimedAt: null, message: oldMessage },
    data: { status: DeliveryStatus.FAILED, attempts: MAX_DELIVERY_ATTEMPTS },
  })
  const staleClaim = await prisma.groupMessageRecipient.updateMany({
    where: { status: DeliveryStatus.PENDING, claimedAt: { lt: new Date(now.getTime() - GROUP_MESSAGE_LEASE_MS) }, message: oldMessage },
    data: { status: DeliveryStatus.UNKNOWN },
  })
  const closed = neverSent.count + staleClaim.count
  if (closed > 0) {
    logger.info(`[groupMessage] sweep: closed ${closed} stale recipient(s) (${neverSent.count} never sent -> FAILED, ${staleClaim.count} stale claim -> UNKNOWN)`)
  }
  return closed
}

/**
 * Scheduler job: retry recent messages that still have queued or failed
 * recipients (a missed immediate drain, an SMTP blip, a crash mid-send), and
 * close out PENDING recipients of messages past the retry window.
 * @param now current instant
 * @returns summed counts (numbers only, so the scheduler log never carries PII)
 */
export async function runGroupMessageSweep(now: Date): Promise<DeliverCounts & { messages: number; closed: number }> {
  const total: DeliverCounts & { messages: number; closed: number } = { sent: 0, failed: 0, unknown: 0, inFlight: 0, messages: 0, closed: 0 }
  total.closed = await closeStaleRecipients(now)
  const messages = await prisma.groupMessage.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - RETRY_WINDOW_MS) },
      recipients: { some: openRecipientWhere(now) },
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: SWEEP_MESSAGE_LIMIT,
  })
  for (const m of messages) {
    // One message whose body cannot be decrypted (corrupt, or a retired key) must not starve the rest.
    let c: Awaited<ReturnType<typeof deliverGroupMessage>>
    try {
      c = await deliverGroupMessage(m.id)
    } catch (err) {
      logger.error(`[groupMessage] sweep: delivery of message ${m.id} threw — skipped (${err instanceof Error ? err.message : "unknown error"})`)
      continue
    }
    total.sent += c.sent; total.failed += c.failed; total.unknown += c.unknown; total.inFlight += c.inFlight
    total.messages++
    if (c.aborted) break
  }
  return total
}
