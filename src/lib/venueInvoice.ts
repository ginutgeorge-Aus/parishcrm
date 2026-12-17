import { prisma } from "@/lib/prisma"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { logAudit } from "@/lib/audit"
import { encrypt } from "@/lib/crypto"
import { sendVenueUsageRequestEmail, isAmbiguousDeliveryError, EMAIL_NOT_CONFIGURED } from "@/lib/email"
import { getChurchSettings } from "@/lib/churchSettings"
import { getEmailTemplate } from "@/lib/emailTemplateStore"
import { logger } from "@/lib/logger"
import { readVenueUsageSettings, type VenueUsageSettings } from "@/lib/venueUsageSettings"
import { serializableWrite } from "@/lib/serializableWrite"
import { isP2002 } from "@/lib/validation"
import { VENUE_SENDING_WARNING_TTL_MS } from "@/lib/venueApproval"
import type { Prisma } from "@/lib/generated/prisma/client"
import {
  buildRequestEmail, confirmedOnly, monthCompleteness, monthRange, ccAddressesWithDropped, totalHours,
  type MonthCompleteness, type VenueBookingStatusValue, type VenueUsageLine,
} from "@/lib/venueUsage"

/** Most bookings one month may hold; creates enforce it and month reads `take` it (warning when they hit it). */
export const MAX_ROWS_PER_MONTH = 200

/** User-facing error when another send of the same month holds the in-flight claim (see `deliverInvoiceRequest`). */
export const INVOICE_SEND_BUSY_ERROR =
  "This month's invoice request is being sent right now. Wait a minute, refresh, and check before sending again."

/** User-facing error when a send of the month succeeded after this one was prepared (a double click, or the job). */
export const INVOICE_ALREADY_SENT_ERROR =
  "This month's invoice request was just sent. Refresh the page; use \"Send again\" only if it needs to go again."

/** User-facing error when the month's confirmed bookings changed after the request was prepared (nothing was sent). */
export const INVOICE_ROWS_CHANGED_ERROR = "The bookings for this month changed while the request was being prepared. Nothing was sent; try again."

/** User-facing error when the send claim could not be written (database error; nothing was sent). */
export const INVOICE_CLAIM_FAILED_ERROR = "The invoice request could not be started (database error). Nothing was sent; try again in a moment."

/** User-facing error when the claim kept conflicting with concurrent booking changes (nothing was sent). */
export const INVOICE_CLAIM_CONFLICT_ERROR = "The bookings for this month are being changed right now. Nothing was sent; try again in a moment."

/** User-facing error when a create would push a month past {@link MAX_ROWS_PER_MONTH}. */
export const MONTH_FULL_ERROR = `A month can hold at most ${MAX_ROWS_PER_MONTH} bookings. Delete some before adding more.`

/**
 * Log a warning when a capped month read came back full, so a truncated list is never silent.
 * @param source log prefix naming the caller
 * @param month "YYYY-MM" that was read
 * @param count rows the read returned
 */
export function warnIfMonthCapped(source: string, month: string, count: number): void {
  if (count >= MAX_ROWS_PER_MONTH) {
    logger.warn(`[${source}] month read hit the row cap; later rows are ignored`, { month, cap: MAX_ROWS_PER_MONTH })
  }
}

/**
 * Run a write that follows an email already sent; never throws, logs failures (no PII).
 * @param what short label for the log
 * @param month "YYYY-MM" for log context
 * @param fn the write
 * @param attempts how many tries before giving up
 * @returns whether the write succeeded
 */
async function afterSendWrite(what: string, month: string, fn: () => Promise<unknown>, attempts: number): Promise<boolean> {
  for (let i = 1; i <= attempts; i++) {
    try {
      await fn()
      return true
    } catch (e) {
      if (i === attempts) {
        logger.error(`[venueInvoice] ${what}`, { month, attempts, error: e instanceof Error ? e.message : String(e) })
      }
    }
  }
  return false
}

export type ActorInfo = { name: string; email: string | null }
export type Recipients = { to: string; cc: string[]; replyTo: string }

/**
 * Look up a user's display name and email (the session never carries the email).
 * @param userId acting user id
 */
export async function loadActor(userId: number): Promise<ActorInfo> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } })
  return { name: user?.name ?? "", email: user?.email || null }
}

/**
 * Case-insensitive de-duplicated list of non-blank addresses, excluding `exclude`.
 * @param list candidate addresses
 * @param exclude an address to leave out (the To address)
 */
function dedupeAddresses(list: (string | null | undefined)[], exclude: string): string[] {
  const seen = new Set([exclude.toLowerCase()])
  const out: string[] = []
  for (const a of list) {
    const v = a?.trim()
    if (!v || seen.has(v.toLowerCase())) continue
    seen.add(v.toLowerCase())
    out.push(v)
  }
  return out
}

/**
 * CC addresses from a stored list, warning (count only, never the addresses) when entries were skipped.
 * @param stored the saved setting value
 * @param which which list, for the log line
 */
function ccList(stored: string, which: "invoice" | "booking"): string[] {
  const { list, dropped } = ccAddressesWithDropped(stored)
  if (dropped > 0) logger.warn(`[venueInvoice] ${which} CC list: skipped invalid, duplicate or over-cap entries`, { dropped })
  return list
}

/**
 * To / CC / Reply-To for the invoice request. Reply-To is the configured address, else the acting
 * user's email; the scheduler (no actor) uses the configured address or none.
 * @param settings venue settings
 * @param actor the acting user, or null for the scheduler
 */
export function invoiceRecipients(settings: VenueUsageSettings, actor: ActorInfo | null): Recipients {
  const replyTo = settings.replyToEmail || actor?.email || ""
  return { to: settings.contactEmail, replyTo, cc: dedupeAddresses([...ccList(settings.ccEmail, "invoice"), replyTo, actor?.email], settings.contactEmail) }
}

/**
 * To / CC / Reply-To for booking requests and cancellation notices: the booking CC list plus the effective reply-to.
 * @param settings venue settings
 * @param actor the acting user
 */
export function bookingRecipients(settings: VenueUsageSettings, actor: ActorInfo | null): Recipients {
  const replyTo = settings.replyToEmail || actor?.email || ""
  return { to: settings.contactEmail, replyTo, cc: dedupeAddresses([...ccList(settings.bookingCcEmails, "booking"), replyTo], settings.contactEmail) }
}

export type InvoicePrep = {
  settings: VenueUsageSettings
  rows: VenueUsageLine[]
  /** Version of the month's CONFIRMED rows when `rows` was read; the claim and post-send check compare against it. */
  version: MonthVersion
  completeness: MonthCompleteness
  subject: string
  text: string
  html: string
  to: string
  cc: string[]
  replyTo: string
  last: {
    status: string | null; sentAt: Date | null; errorMessage: string | null
    approvedAt: Date | null; approvedByName: string | null; autoSent: boolean
    /** Set when an earlier send was accepted by the mail server but its outcome was never recorded. */
    sentUnrecordedAt: Date | null
  } | null
}

/**
 * A month's bookings (all statuses, capped), in the order the invoice lists them.
 * @param start first day of the month (UTC midnight)
 * @param end last day of the month (UTC midnight)
 * @param db client to read with (a transaction client inside the send claim)
 */
function readMonthRows(start: Date, end: Date, db: Pick<Prisma.TransactionClient, "venueUsage"> = prisma) {
  return db.venueUsage.findMany({
    where: { date: { gte: start, lte: end } },
    orderBy: [{ date: "asc" }, { startTime: "asc" }],
    take: MAX_ROWS_PER_MONTH,
    select: { date: true, startTime: true, endTime: true, status: true, updatedAt: true },
  })
}

/** Cheap change marker for a month's CONFIRMED rows: how many there are and the newest `updatedAt` (ms, or null). */
type MonthVersion = { count: number; maxUpdatedMs: number | null }

/**
 * The {@link MonthVersion} of rows already in memory (the prepare read), so it matches {@link readMonthVersion}.
 * @param rows rows of one month (any status; non-CONFIRMED rows are ignored)
 */
function versionOfRows(rows: readonly { status?: VenueBookingStatusValue; updatedAt: Date }[]): MonthVersion {
  const confirmed = confirmedOnly(rows)
  return { count: confirmed.length, maxUpdatedMs: confirmed.reduce<number | null>((m, r) => Math.max(m ?? 0, r.updatedAt.getTime()), null) }
}

/**
 * Aggregate version of a month's CONFIRMED rows (count + max `updatedAt`) without reading the rows. Any add, delete,
 * status change or edit moves it (edits bump `updatedAt`); a booking-request stamp on a row also does, which only
 * makes the check conservative (refused send, retry).
 * @param start first day of the month (UTC midnight)
 * @param end last day of the month (UTC midnight)
 * @param db client to read with (a transaction client inside the send claim)
 */
async function readMonthVersion(start: Date, end: Date, db: Pick<Prisma.TransactionClient, "venueUsage"> = prisma): Promise<MonthVersion> {
  const a = await db.venueUsage.aggregate({
    where: { date: { gte: start, lte: end }, status: "CONFIRMED" },
    _count: { _all: true },
    _max: { updatedAt: true },
  })
  return { count: a._count._all, maxUpdatedMs: a._max.updatedAt?.getTime() ?? null }
}

/** Whether two {@link MonthVersion}s are equal. */
function sameVersion(a: MonthVersion, b: MonthVersion): boolean {
  return a.count === b.count && a.maxUpdatedMs === b.maxUpdatedMs
}

/**
 * After a successful send, whether the month's CONFIRMED rows still match what the email listed. A booking edit
 * that committed between {@link prepareInvoiceRequest} and the send is otherwise invisible. Never throws (the
 * email has gone): a failed re-read is logged and reported as `null` (unknown), so the caller can leave the check
 * recoverable instead of recording a clean result (#550).
 * @param p the prepared request that was sent
 * @param month "YYYY-MM"
 * @returns true when changed, false when unchanged, null when the re-read failed
 */
async function changedDuringSend(p: InvoicePrep, month: string): Promise<boolean | null> {
  try {
    const { start, end } = monthRange(month)
    const stale = !sameVersion(await readMonthVersion(start, end), p.version)
    if (stale) logger.warn("[venueInvoice] bookings changed while the invoice request was being sent", { month })
    return stale
  } catch (e) {
    logger.error("[venueInvoice] post-send re-check of the month failed", { month, error: e instanceof Error ? e.message : String(e) })
    return null
  }
}

/** Result of {@link claimSending}: refused (with the reason shown to the user), or this send's stamp. */
type SendClaim = { refused: string } | { refused: null; stamp: Date }

/**
 * Claim the month for this send by stamping `sendingAt`. Refuses, without stamping (#528), when:
 * - another send's stamp is younger than {@link VENUE_SENDING_WARNING_TTL_MS} (double click, or a manual send
 *   overlapping the job);
 * - the month is already sent and this is not an explicit resend, or (for a resend) another send succeeded, or
 *   another unrecorded send was marked, after `p` was prepared (a second click that arrives once the first finished, or the job after a manual send);
 * - the month's CONFIRMED rows no longer match the version `p` was prepared from (an edit committed after prepare: sending would email old hours);
 * - the transaction kept hitting serialization conflicts (a racing claim, or booking edits of the month).
 *
 * Runs in one Serializable transaction that also re-reads the month's bookings. Every booking write (create, edit, delete, bulk
 * status change, add-all) and the month approval runs Serializable and
 * reads the request row, so an edit concurrent with the claim forms a read/write cycle with it and Postgres aborts
 * one (the edit's retry then sees `sendingAt` and warns). That closes the window where an edit whose snapshot
 * predates the stamp commits after the post-send re-check (#509 #512). Two claims inserting the same new month
 * collide on the unique month, and the loser is refused as busy.
 *
 * Any other failure (timeout, dropped connection) also refuses: sending without a stamp would bypass the
 * double-send guard, and a refused send is safe to retry.
 * @param p the prepared request (its rows and last outcome are compared with the re-read)
 * @param month "YYYY-MM"
 * @param resend whether the caller explicitly confirmed sending a month that was already sent
 * @returns the refusal reason, or the stamp written
 */
async function claimSending(p: InvoicePrep, month: string, resend: boolean): Promise<SendClaim> {
  const stamp = new Date()
  const cutoff = new Date(stamp.getTime() - VENUE_SENDING_WARNING_TTL_MS)
  try {
    const r = await serializableWrite(async (tx): Promise<SendClaim> => {
      const row = await tx.venueUsageRequest.findUnique({ where: { month }, select: { sendingAt: true, status: true, sentAt: true, sentUnrecordedAt: true } })
      if (row?.sendingAt && row.sendingAt >= cutoff) return { refused: INVOICE_SEND_BUSY_ERROR }
      // Checked here, not only against `p.last`: a manual send can finish between the job's status read and its
      // prepare, so `p.last` already says SUCCESS and only `resend` tells a deliberate resend from a duplicate.
      const alreadySent = row?.status === SendOutcome.SUCCESS && (!resend || row.sentAt?.getTime() !== p.last?.sentAt?.getTime())
      // A send the mail server accepted but whose outcome was never written counts as sent too (#857): only an explicit resend passes.
      // A resend is confirmed against the marker it saw at prepare: a changed marker means another resend went out since (#857).
      const markerChanged = row?.sentUnrecordedAt?.getTime() !== p.last?.sentUnrecordedAt?.getTime()
      if (alreadySent || (row?.sentUnrecordedAt && (!resend || markerChanged))) return { refused: INVOICE_ALREADY_SENT_ERROR }
      const { start, end } = monthRange(month)
      if (!sameVersion(await readMonthVersion(start, end, tx), p.version)) return { refused: INVOICE_ROWS_CHANGED_ERROR }
      await tx.venueUsageRequest.upsert({ where: { month }, create: { month, sendingAt: stamp }, update: { sendingAt: stamp } })
      return { refused: null, stamp }
    }, { error: "conflict" })
    if (!("error" in r)) return r
    logger.warn("[venueInvoice] send claim kept conflicting with concurrent changes; refused", { month })
    return { refused: INVOICE_CLAIM_CONFLICT_ERROR }
  } catch (e) {
    if (isP2002(e)) return { refused: INVOICE_SEND_BUSY_ERROR }
    logger.error("[venueInvoice] could not claim the invoice request; refused, nothing sent", { month, error: e instanceof Error ? e.message : String(e) })
    return { refused: INVOICE_CLAIM_FAILED_ERROR }
  }
}

/**
 * Clear this send's in-flight stamp when the outcome write (which clears it too) did not land. Fenced on the stamp
 * itself so it never clears a later send's claim (#528). Never throws (an abandoned stamp stops counting after its TTL).
 * @param month "YYYY-MM"
 * @param stamp the `sendingAt` value this send wrote
 */
async function clearSending(month: string, stamp: Date): Promise<void> {
  try {
    await prisma.venueUsageRequest.updateMany({ where: { month, sendingAt: stamp }, data: { sendingAt: null } })
  } catch (e) {
    logger.error("[venueInvoice] could not clear the in-flight stamp", { month, error: e instanceof Error ? e.message : String(e) })
  }
}

/**
 * Mark a month as sent-but-unrecorded after the email went out and the outcome write failed. Fenced so a later send's
 * clean SUCCESS is never marked: only a row that is not SUCCESS, or still holds the earlier SUCCESS this send read.
 * Never throws (retried once, then logged).
 * @param p the prepared request that was sent
 * @param month "YYYY-MM"
 */
async function markUnrecorded(p: InvoicePrep, month: string): Promise<void> {
  const fence: Prisma.VenueUsageRequestWhereInput[] = [{ status: null }, { status: { not: SendOutcome.SUCCESS } }]
  if (p.last?.status === SendOutcome.SUCCESS && p.last.sentAt) fence.push({ sentAt: p.last.sentAt })
  await afterSendWrite("could not write the sent-but-unrecorded marker", month, () => prisma.venueUsageRequest.updateMany({
    where: { month, OR: fence }, data: { sentUnrecordedAt: new Date() },
  }), 2)
}

/**
 * Load the month, build the invoice-request email (template-driven) and resolve recipients. Callers gate first.
 * @param month "YYYY-MM"
 * @param actor the acting user, or null for the scheduler
 */
export async function prepareInvoiceRequest(month: string, actor: ActorInfo | null): Promise<InvoicePrep> {
  const settings = await readVenueUsageSettings()
  const { start, end } = monthRange(month)
  const [all, churchSettings, template, last] = await Promise.all([
    readMonthRows(start, end),
    getChurchSettings(),
    getEmailTemplate("venueInvoiceRequest"),
    prisma.venueUsageRequest.findUnique({
      where: { month },
      select: {
        status: true, sentAt: true, errorMessage: true, approvedAt: true, autoSent: true, sentUnrecordedAt: true,
        approvedBy: { select: { name: true } },
      },
    }),
  ])
  warnIfMonthCapped("venueInvoice", month, all.length)
  const rows = confirmedOnly(all)
  const { subject, text, html } = buildRequestEmail({
    churchName: churchSettings.name, venueName: settings.venueName, contactName: settings.contactName,
    month, rows, senderName: actor?.name ?? null, template,
  })
  const { to, cc, replyTo } = invoiceRecipients(settings, actor)
  return {
    settings, rows, version: versionOfRows(all), completeness: monthCompleteness(month, all), subject, text, html, to, cc, replyTo,
    last: last
      ? {
          status: last.status, sentAt: last.sentAt, errorMessage: last.errorMessage,
          approvedAt: last.approvedAt, approvedByName: last.approvedBy?.name ?? null, autoSent: last.autoSent,
          sentUnrecordedAt: last.sentUnrecordedAt,
        }
      : null,
  }
}

/**
 * Send the prepared invoice request and record the outcome (also on failure). A failed RESEND after an
 * earlier SUCCESS records only the error, so the month still reads as sent and the job cannot send a duplicate.
 * "Sent" is `status === "SUCCESS"`, never `sentAt != null` (FAILED sends also stamp `sentAt`).
 *
 * Once the email has gone, nothing after it may turn the result into a failure (that would make the job or
 * the user send again): the SUCCESS write is retried once, then logged loudly, and the audit write never
 * throws. Residual window: if both SUCCESS writes fail (or the process dies between the send and the
 * write), the row does not read as sent, so a later manual send or job run could email the venue again.
 * `recorded: false` reports that case: the job then never releases its claim and always writes
 * `reminderSentAt` (closing the month for it), and a manual send warns the user not to send again. A
 * process death between the send and the write is not covered.
 *
 * In-flight window (#509 #512 #528): before the email goes, {@link claimSending} stamps `sendingAt` in a
 * Serializable transaction that re-reads the month. A live stamp from another send, a SUCCESS recorded since `p` was
 * prepared, or bookings that changed since then refuse the send (`status: "BUSY"`, `errorMessage` says why: nothing
 * is sent or recorded), so a double click or a manual send overlapping the job cannot email the venue twice, and
 * old hours are never sent knowingly. The outcome write clears the stamp (the only claim live, since others are
 * refused until it expires); if it did not land, a clear fenced on the stamp's own value runs instead. While the
 * stamp is live, a booking edit warns the editor (see `sentOrSendingMonthsTx`; `status` keeps its SUCCESS/FAILED
 * meaning). An edit that lands after the claim is caught by re-reading the month once the SUCCESS is recorded:
 * `stale: true` means the venue got rows that no longer match. The SUCCESS outcome write stores `staleAt: null` and the
 * `sentRowCount`/`sentHours` snapshot (the job's notices-only retry reads them); a separate fenced best-effort write then
 * sets `staleAt` when stale (the audit metadata also carries `stale`) and callers tell staff to check and resend.
 * If that write fails, the job's notices-only retry falls back to the audit row's `stale` flag (the row carries this send's
 * `sentAt`); if the process dies before the audit row too, the retry re-derives the check from the rows (#550).
 * When a SUCCESS went out but the outcome write failed over an earlier SUCCESS, the row still holds the earlier
 * send's `staleAt`/snapshot; a fenced best-effort write replaces them with this send's values.
 * An ambiguous delivery error (`isAmbiguousDeliveryError`: timeout/reset) is not FAILED: it takes the sent-but-unrecorded path (`recorded: false`, `sentUnrecordedAt` marker, no outcome row) so the venue is not emailed twice.
 * @param p result of {@link prepareInvoiceRequest}
 * @param ctx month, acting user (null = scheduler), whether the scheduler sent it, whether it is an explicit resend;
 *   `onNotSent` runs when the send failed because no mail transport is configured (nothing left the building), e.g. to refund a charged rate-limit slot
 * @returns the send status (BUSY = refused before sending; `errorMessage` is the user-facing reason), its error, whether the outcome row was
 *   written (`recorded`), whether the month's CONFIRMED rows changed during the send (`stale`), and the row count and
 *   total hours the request listed (`snapshot`, the same values stored as `sentRowCount`/`sentHours`)
 */
export async function deliverInvoiceRequest(
  p: InvoicePrep,
  ctx: { month: string; userId: number | null; autoSent: boolean; resend: boolean; beforeSend?: () => Promise<string | null>; onNotSent?: () => Promise<void> },
): Promise<{
  status: typeof SendOutcome.SUCCESS | typeof SendOutcome.FAILED | "BUSY"; errorMessage: string | null; recorded: boolean; stale: boolean; snapshot: { rowCount: number; hours: number }
}> {
  const snapshot = { rowCount: p.rows.length, hours: totalHours(p.rows) }
  const claim = await claimSending(p, ctx.month, ctx.resend)
  if (claim.refused !== null) {
    logger.warn("[venueInvoice] invoice request refused before sending", { month: ctx.month, reason: claim.refused })
    return { status: "BUSY", errorMessage: claim.refused, recorded: false, stale: false, snapshot }
  }
  // Caller hook run once the send claim is held (e.g. to charge a rate-limit slot), so a refused or no-op request never
  // spends allowance. A returned string refuses the send: release our claim, nothing is sent or recorded.
  if (ctx.beforeSend) {
    let refusal: string | null
    try {
      refusal = await ctx.beforeSend()
    } catch (e) {
      await clearSending(ctx.month, claim.stamp)
      throw e
    }
    if (refusal !== null) {
      await clearSending(ctx.month, claim.stamp)
      return { status: "BUSY", errorMessage: refusal, recorded: false, stale: false, snapshot }
    }
  }
  let status: typeof SendOutcome.SUCCESS | typeof SendOutcome.FAILED = SendOutcome.SUCCESS
  let errorMessage: string | null = null
  let ambiguous = false
  try {
    await sendVenueUsageRequestEmail({
      to: p.to, cc: p.cc.length ? p.cc.join(", ") : undefined, replyTo: p.replyTo || undefined,
      subject: p.subject, html: p.html, text: p.text,
    })
  } catch (err) {
    if (isAmbiguousDeliveryError(err)) {
      // Delivery unknown (timeout / reset after the request left): the venue may well have the email. Treat as sent but
      // not recorded (AUD-4-30), so neither the job nor a plain send emails the venue again; never mark it FAILED.
      ambiguous = true
      logger.warn("[venueInvoice] send outcome ambiguous; treating as sent but not recorded", { month: ctx.month })
    } else {
      status = SendOutcome.FAILED
      // Transport not configured: nothing was handed to a mail server, so let the caller give back its charged slot.
      if ((err as { code?: string } | null)?.code === EMAIL_NOT_CONFIGURED && ctx.onNotSent) {
        try { await ctx.onNotSent() } catch { /* best-effort refund */ }
      }
      // Fixed string: raw SMTP text can echo the recipient address and is stored on the row.
      errorMessage = "Email send failed"
    }
  }
  const data = {
    sentAt: new Date(), sentTo: encrypt(p.to), status, errorMessage, sentById: ctx.userId, autoSent: ctx.autoSent, sendingAt: null,
    // A SUCCESS send replaces the stale flag and the sent snapshot; a FAILED one leaves them alone.
    ...(status === SendOutcome.SUCCESS ? { staleAt: null, sentUnrecordedAt: null, sentRowCount: snapshot.rowCount, sentHours: snapshot.hours } : {}),
    // A month sent by hand is closed for the monthly job too, so it stops re-claiming it on days 1-7.
    ...(status === SendOutcome.SUCCESS && !ctx.autoSent ? { reminderSentAt: new Date() } : {}),
  }
  const record = () => prisma.venueUsageRequest.upsert({ where: { month: ctx.month }, create: { month: ctx.month, ...data }, update: data })
  let recorded = false
  try {
    if (ambiguous) {
      // No outcome row: the marker below (written before the claim is released) is the record.
      recorded = false
    } else if (status === SendOutcome.SUCCESS) {
      recorded = await afterSendWrite("invoice request was SENT but the success was not recorded", ctx.month, record, 2)
    } else {
      if (p.last?.status === SendOutcome.SUCCESS) {
        await prisma.venueUsageRequest.update({ where: { month: ctx.month }, data: { errorMessage, sendingAt: null } })
      } else {
        await record()
      }
      recorded = true
    }
  } finally {
    if (!recorded) {
      // The email went out but the outcome did not land: leave a durable marker (a small separate write, retried) so the job
      // and a non-resend send see the month as sent and cannot email the venue again (#857). Written BEFORE the claim is
      // released, so no concurrent send can slip into the gap. Best-effort: if the database is down for this write too,
      // the manual-send message and the job's own unrecorded handling remain the guard.
      if (status === SendOutcome.SUCCESS) await markUnrecorded(p, ctx.month)
      // The outcome write also cleared the stamp; when it did not land, clear our own stamp so edits stop warning.
      await clearSending(ctx.month, claim.stamp)
    }
  }
  // Re-check only after the outcome is recorded, so no read sits between the send and its record.
  const checked = status === SendOutcome.SUCCESS ? await changedDuringSend(p, ctx.month) : false
  const stale = checked === true
  // The re-check itself failed (not "unchanged"): the audit row must not claim a finished clean check (#550).
  const recheckFailed = checked === null
  // Best-effort and separate from the outcome upsert, so a failure here never undoes the success record after the email
  // went out. Two tries; fenced on this send's `sentAt` so a later send's row is never touched. The outcome write
  // already cleared `staleAt`, so this only ever sets it.
  if (stale && recorded) {
    await afterSendWrite("staleAt write failed", ctx.month, () => prisma.venueUsageRequest.updateMany({
      where: { month: ctx.month, sentAt: data.sentAt }, data: { staleAt: new Date() },
    }), 2)
  }
  // A SUCCESS that could not be recorded over an earlier SUCCESS leaves that send's flag and snapshot on the row. Replace
  // them, and the send's provenance, with this send's (fenced on the earlier `sentAt`, so a later send's row is never touched); best-effort.
  if (status === SendOutcome.SUCCESS && !recorded && p.last?.status === SendOutcome.SUCCESS && p.last.sentAt) {
    await afterSendWrite("could not replace the earlier send's snapshot", ctx.month, () => prisma.venueUsageRequest.updateMany({
      where: { month: ctx.month, status: SendOutcome.SUCCESS, sentAt: p.last!.sentAt! },
      data: { staleAt: stale ? new Date() : null, sentAt: data.sentAt, sentTo: data.sentTo, sentById: data.sentById, autoSent: data.autoSent, sentRowCount: snapshot.rowCount, sentHours: snapshot.hours },
    }), 2)
  }
  await afterSendWrite("audit write failed", ctx.month, () => logAudit(
    ctx.userId, status === SendOutcome.SUCCESS ? "VENUE_USAGE_REQUEST_SENT" : "VENUE_USAGE_REQUEST_FAILED", "VenueUsageRequest", undefined,
    {
      month: ctx.month, rows: snapshot.rowCount, resend: ctx.resend, autoSent: ctx.autoSent, ...(stale ? { stale: true } : {}), ...(ambiguous ? { ambiguous: true } : {}),
      // Ties the row to this send, so the notices-only retry can tell a finished stale check from a lost one (#550).
      // When the re-check itself failed, `sentAt` is left out and `recheckFailed` set, so the retry re-derives instead.
      ...(status === SendOutcome.SUCCESS ? (recheckFailed ? { recheckFailed: true } : { sentAt: data.sentAt.toISOString() }) : {}),
    },
  ), 1)
  return { status, errorMessage, recorded, stale, snapshot }
}
