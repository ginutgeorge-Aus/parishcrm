import "server-only"
import * as React from "react"
import * as nodemailer from "nodemailer"
import { render } from "@react-email/render"
import { ReceiptEmail } from "@/lib/emails/ReceiptEmail"
import type { ReceiptData } from "@/lib/emails/ReceiptEmail"
import { WelcomeEmail } from "@/lib/emails/WelcomeEmail"
import { PasswordResetEmail } from "@/lib/emails/PasswordResetEmail"
import { FamilyUpdateInviteEmail } from "@/lib/emails/FamilyUpdateInviteEmail"
import { DgrReceiptEmail } from "@/lib/emails/DgrReceiptEmail"
import { GivingStatementEmail } from "@/lib/emails/GivingStatementEmail"
import type { GivingStatementEmailData } from "@/lib/emails/GivingStatementEmail"
import { RegistrationConfirmationEmail } from "@/lib/emails/RegistrationConfirmationEmail"
import type { RegistrationConfirmationData } from "@/lib/emails/RegistrationConfirmationEmail"
import { EventReminderEmail } from "@/lib/emails/EventReminderEmail"
import type { EventReminderData } from "@/lib/emails/EventReminderEmail"
import { RosterAssignmentEmail, rosterEmailSubject } from "@/lib/emails/RosterAssignmentEmail"
import type { RosterAssignmentData } from "@/lib/emails/RosterAssignmentEmail"
import { PaymentReminderEmail } from "@/lib/emails/PaymentReminderEmail"
import type { PaymentReminderData } from "@/lib/emails/PaymentReminderEmail"
import { WaitlistSeatEmail } from "@/lib/emails/WaitlistSeatEmail"
import type { WaitlistSeatData } from "@/lib/emails/WaitlistSeatEmail"
import { FundraiserReminderEmail } from "@/lib/emails/FundraiserReminderEmail"
import type { FundraiserReminderData } from "@/lib/emails/FundraiserReminderEmail"
import { MembershipNotificationEmail } from "@/lib/emails/MembershipNotificationEmail"
import { WelcomeLetterEmail } from "@/lib/emails/WelcomeLetterEmail"
import type { WelcomeLetterModel } from "@/lib/welcomeLetter"
import { prisma } from "@/lib/prisma"
import { getEmailTemplate, getChurchName, getEmailFooter } from "@/lib/emailTemplateStore"
import { applyVars } from "@/lib/emailTemplates"
import { withRetry } from "@/lib/retry"
import { escapeHtml } from "@/lib/escapeHtml"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { zoneLabel } from "@/lib/dates"
import { isResendConfigured, senderAddress } from "@/lib/mailConfig"
import { createResendTransport, isResendAmbiguous } from "@/lib/resendTransport"
import { isDemoMode } from "@/lib/demoMode"
import { splitOutsideQuotes } from "@/lib/recipientList"

// Lazily-initialized module-level singleton. nodemailer.createTransport pools
// SMTP connections internally and is designed to be called once, not per send —
// re-creating it on every email opens a fresh connection each time (a 200-row
// batch would open 200). Created on first use (not at import) so the module can
// be imported during build/test without SMTP creds present.
// Both Gmail SMTP and the Resend API expose this one call.
type MailTransport = { sendMail(options: TransportMailOptions): Promise<unknown> }

let cachedTransporter: MailTransport | null = null
let cachedResend: { key: string; transport: MailTransport } | null = null

/** Error `code` set when no mail transport is configured, so nothing could have been handed to a mail server. */
export const EMAIL_NOT_CONFIGURED = "EMAIL_NOT_CONFIGURED"

/**
 * Builds the "transport not configured" error (carries `code: EMAIL_NOT_CONFIGURED`).
 * @param detail what is missing
 */
function notConfiguredError(detail: string): Error {
  return Object.assign(new Error(`Email not configured: ${detail}`), { code: EMAIL_NOT_CONFIGURED })
}

function makeTransporter(): { transporter: MailTransport; user: string } {
  // Live demo: swallow every send (OTP, receipts, registrations, owner alerts).
  // Log the fact only — never recipient, subject, or body. Not cached, so a
  // toggled env (tests) never reuses this stub for real mail.
  if (isDemoMode()) {
    const demoTransport: MailTransport = {
      sendMail: async () => {
        console.log("[DEMO_MODE] email suppressed")
        return { messageId: "demo-suppressed" }
      },
    }
    return { transporter: demoTransport, user: "demo@demo.invalid" }
  }

  // E2E: short-circuit to an in-memory stub so tests assert success without SMTP.
  // Dead code in prod (env var unset). Covers sendEmail + sendReceiptEmail (single chokepoint).
  if (process.env.E2E_MOCK_EMAIL === "true") {
    if (!cachedTransporter) {
      cachedTransporter = {
        sendMail: (opts: { to: string | string[]; subject?: string }) => {
          // Log the recipient only — never echo the subject or body, even in
          // e2e. OTP codes live in the email body, not the
          // subject, so keeping logs to the recipient avoids leaking them.
          console.log("[E2E_MOCK_EMAIL] sendMail", opts.to)
          return Promise.resolve({ messageId: "e2e-mock", accepted: [opts.to].flat(), rejected: [] })
        },
      } as unknown as MailTransport
    }
    return { transporter: cachedTransporter, user: process.env.GMAIL_USER ?? "e2e@test.local" }
  }

  // Resend (HTTPS) replaces Gmail SMTP on hosts that block SMTP. Cached per key
  // so a changed env (tests, config reload) never reuses a stale transport.
  const apiKey = process.env.RESEND_API_KEY
  if (isResendConfigured() && apiKey) {
    const from = process.env.MAIL_FROM
    if (!from) throw notConfiguredError("MAIL_FROM missing (required with RESEND_API_KEY)")
    if (cachedResend?.key !== apiKey) cachedResend = { key: apiKey, transport: createResendTransport(apiKey) }
    return { transporter: cachedResend.transport, user: from }
  }

  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw notConfiguredError("GMAIL_USER or GMAIL_APP_PASSWORD missing")
  if (!cachedTransporter) {
    // Explicit SMTP deadlines (nodemailer defaults: 2 min connect, 10 min socket
    // idle). A send is at most 3 attempts + 1 owner alert, so these keep one send
    // — and so one parallel reminder chunk — well under the reminder sweep's
    // 10-min lease.
    cachedTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user, pass },
      connectionTimeout: 20_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    })
  }
  return { transporter: cachedTransporter, user }
}

// nodemailer surfaces transport problems with a string `code` and SMTP replies
// with a numeric `responseCode`. Retrying is only SAFE when the message provably
// never reached the server — a retry after the server already accepted it delivers
// a duplicate: SMTP can accept the mail and then lose the final ack, so a
// socket error at that point is ambiguous, not a clean failure. Only retry errors
// that occur BEFORE message submission:
//   - 4xx SMTP reply (greylist/rate-limit/temp reject) — server refused before accepting.
//   - Connection-establishment failures (refused/DNS/TLS handshake) — never sent DATA.
// Auth failures (5xx / EAUTH → 535) and hard rejects are permanent.
export function isTransientSmtpError(err: unknown): boolean {
  const e = err as { code?: string; responseCode?: number }
  if (typeof e?.responseCode === "number") return e.responseCode >= 421 && e.responseCode < 500
  if (typeof e?.code === "string") {
    // Pre-submission only: connection refused, DNS lookup failure, TLS handshake
    // failure, generic connection error. (Notably excludes ETIMEDOUT/ECONNRESET/
    // ESOCKET/EPIPE — those can strike after DATA and are handled as ambiguous.)
    return ["ECONNREFUSED", "EDNS", "EAI_AGAIN", "ETLS", "ECONNECTION"].includes(e.code)
  }
  return false
}

// Post-submission-ambiguous socket errors: a timeout/reset/broken-pipe can
// occur after the message DATA was sent but before the acceptance reply arrived, so
// the mail may already be delivered. These are NOT retried (a retry risks a
// duplicate); instead the send fails and the owner is alerted with an "unknown
// delivery" signal so a human decides, rather than an automatic resend.
export function isAmbiguousDeliveryError(err: unknown): boolean {
  if (isResendAmbiguous(err)) return true
  const e = err as { code?: string }
  return typeof e?.code === "string" && ["ETIMEDOUT", "ECONNRESET", "ESOCKET", "EPIPE"].includes(e.code)
}

/**
 * Reduce a send error to a PII-safe category for owner alerts. Nodemailer appends the
 * SMTP response to `message`, which can echo a recipient address, so only the error
 * `code` and numeric SMTP `responseCode` are kept — never the message text.
 * @param cause the send error
 * @returns e.g. "EENVELOPE, SMTP 550", "network error or timeout" for an ambiguous Resend failure, or "unknown error" when nothing safe is present
 */
export function describeSendError(cause: unknown): string {
  const e = cause as { code?: unknown; responseCode?: unknown; status?: unknown } | null | undefined
  const parts: string[] = []
  if (typeof e?.code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(e.code)) parts.push(e.code)
  if (typeof e?.responseCode === "number") parts.push(`SMTP ${e.responseCode}`)
  if (typeof e?.status === "number") parts.push(`HTTP ${e.status}`) // Resend transport
  if (parts.length) return parts.join(", ")
  // Resend network error/timeout carries no code or status; keep that category
  // (a fixed string, never the raw error text).
  return isResendAmbiguous(cause) ? "network error or timeout" : "unknown error"
}

// Best-effort owner alert when a transactional send exhausts its retries.
// Uses a single raw send — no withRetry, no recursion into sendEmail — and swallows
// its own errors: the caller already handles the original failure, and alerting
// must never throw or loop (if SMTP is globally down this send fails too, harmlessly).
/**
 * Replace email addresses in an error message (AUD-5-47): mail errors can echo a member's address.
 * @param message raw error message
 */
export function scrubAddresses(message: string): string {
  return message.replace(/"(?:[^"\\\r\n]|\\.)+"@[^\s<>"',;()]+|[^\s<>",;()]+@[^\s<>"',;()]+/g, "[address removed]")
}

/**
 * Best-effort owner alert for a failed send (see above). Exported for bulk senders
 * that skip the per-send alert and raise one summary alert per pass instead.
 * @param failedSubject subject (or summary) of what failed
 * @param cause the send error
 * @param ambiguous true when delivery is unknown rather than failed
 * @returns true only when the alert email was handed to the transport (false: no owner address, or the send failed)
 */
export async function alertOwnerEmailFailure(failedSubject: string, cause: unknown, ambiguous = false): Promise<boolean> {
  try {
    // Dynamic import so email.ts's module graph never pulls in Prisma at load —
    // only the (rare) failure path touches the DB.
    const { prisma } = await import("@/lib/prisma")
    const setting = await prisma.appSetting.findUnique({ where: { key: "ownerNotificationEmail" } })
    if (!setting?.value) return false
    const { transporter, user } = makeTransporter()
    const churchName = await getChurchName()
    const subjectText = scrubAddresses(failedSubject)
    const reason = describeSendError(cause)
    const at = new Date()
    const now = `${at.toLocaleString(APP_LOCALE, { timeZone: APP_TIMEZONE })} (${zoneLabel(at)})`
    // Ambiguous: the mail may already have been delivered, so the alert must
    // NOT claim it failed — a human checks whether to resend rather than assuming unsent.
    const subject = ambiguous
      ? `Email delivery UNKNOWN — ${churchName}`
      : `Email delivery failure — ${churchName}`
    const text = ambiguous
      ? `A transactional email had an ambiguous delivery result (a socket error after the message was submitted). It MAY already have been delivered and was NOT automatically resent, to avoid a duplicate. Check with the recipient before resending.\nSubject: ${subjectText}\nReason: ${reason}\nTime: ${now}`
      : `A transactional email failed to send after retries.\nSubject: ${subjectText}\nReason: ${reason}\nTime: ${now}`
    await transporter.sendMail({
      from: mailFrom(churchName, user),
      to: splitRecipients(setting.value),
      subject,
      text,
    })
    return true
  } catch {
    // Nothing more we can do — the mail system itself is unavailable.
    return false
  }
}

type EmailAttachment = { filename: string; content: Buffer | string; contentType: string }

type MailFrom = { name: string; address: string }

/**
 * Structured From header (AUD-5-44): the mail library quotes the display name itself, so a quote or
 * control character in the church name cannot break out of the header.
 * @param name display name (church name); control characters are dropped
 * @param address sender address
 */
export function mailFrom(name: string, address: string): MailFrom {
  return { name: name.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), address }
}

/** Caller-facing options: `to`/`cc` may be a comma-separated list (as stored in settings). */
type MailOptions = {
  from: MailFrom
  to: string
  cc?: string
  replyTo?: string
  subject: string
  html: string
  text: string
  attachments?: EmailAttachment[]
}

/** Options as handed to the transport: recipients are always arrays of single addresses. */
type TransportMailOptions = Omit<MailOptions, "to" | "cc" | "html"> & { to: string[]; cc?: string[]; html?: string }

/**
 * Split a comma-separated recipient list into single addresses. Any entry containing a control
 * character (CR/LF etc.) is dropped whole, so one entry can never smuggle in an extra header line.
 * @param list comma-separated addresses
 * @returns trimmed, non-empty, control-character-free addresses
 */
export function splitRecipients(list: string): string[] {
  return splitOutsideQuotes(list) // commas inside "quoted display names" do not split
    .map((s) => s.trim())
    .filter((s) => s && !/[\u0000-\u001f\u007f]/.test(s))
}

/**
 * Convert caller options to transport options with array recipients.
 * @param options caller options
 */
function toTransportOptions(options: MailOptions): TransportMailOptions {
  const { to, cc, ...rest } = options
  const toList = splitRecipients(to)
  if (toList.length === 0) throw new Error("No valid recipient address in `to`")
  const ccList = cc ? splitRecipients(cc) : []
  return { ...rest, to: toList, ...(ccList.length ? { cc: ccList } : {}) }
}

/**
 * Append the admin-configured footer to an email's HTML and plain-text bodies.
 * HTML: escaped paragraph (line breaks kept) inserted before the last `</body>`
 * (case-insensitive), or appended when there is none. Text: `\n\n—\n<footer>`. Blank footer = no-op.
 * @param html rendered HTML body
 * @param text rendered plain-text body
 * @param footer rendered (vars applied) footer text
 */
export function appendEmailFooter(html: string, text: string, footer: string): { html: string; text: string } {
  const f = footer.trim()
  if (!f) return { html, text }
  const para = `<p style="font-size:11px;color:#94a3b8;line-height:1.6;margin-top:16px;white-space:pre-line">${escapeHtml(f)}</p>`
  const idx = html.toLowerCase().lastIndexOf("</body>")
  const outHtml = idx === -1 ? html + para : html.slice(0, idx) + para + html.slice(idx)
  return { html: outHtml, text: `${text}\n\n—\n${f}` }
}

// Single send chokepoint: bounded transient-retry so a Gmail-SMTP hiccup
// self-heals instead of blocking the first send, plus a best-effort owner
// alert when retries are exhausted. EVERY transactional send routes through here —
// no sender may call transporter.sendMail directly, or it silently loses both.
async function sendMailWithRetry(
  transporter: MailTransport,
  baseOptions: MailOptions,
  opts: { alertOwner?: boolean } = {},
): Promise<void> {
  let options = baseOptions
  try {
    const footer = await getEmailFooter()
    options = { ...baseOptions, ...appendEmailFooter(baseOptions.html, baseOptions.text, footer) }
  } catch {
    options = baseOptions // a footer failure must never block a send
  }
  try {
    const transportOptions = toTransportOptions(options)
    await withRetry(() => transporter.sendMail(transportOptions), {
      attempts: 3,
      baseDelayMs: 500,
      isRetryable: isTransientSmtpError,
    })
  } catch (err) {
    // Retries exhausted, a permanent error, or a post-submission-ambiguous socket
    // error — surface to the owner (best-effort), then rethrow so the caller
    // still sees the failure. Ambiguous errors get the "unknown delivery" wording so
    // nobody assumes the mail was lost and blindly resends a possible duplicate.
    if (opts.alertOwner !== false) await alertOwnerEmailFailure(options.subject, err, isAmbiguousDeliveryError(err))
    throw err
  }
}

/**
 * Send one transactional email through the retry chokepoint.
 * @param to recipient address
 * @param subject subject line
 * @param html HTML body
 * @param text plain-text body
 * @param attachments optional attachments
 * @param opts `alertOwner: false` skips the owner failure alert, for bulk sends that report failures per recipient themselves; `replyTo` sets the Reply-To header
 */
export async function sendEmail(
  to: string,
  subject: string,
  html: string,
  text: string,
  attachments?: EmailAttachment[],
  opts?: { alertOwner?: boolean; replyTo?: string }
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const churchName = await getChurchName()
  await sendMailWithRetry(transporter, {
    from: mailFrom(churchName, user),
    to,
    subject,
    html,
    text,
    ...(attachments?.length ? { attachments } : {}),
    ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
  }, opts)
}

/**
 * Send a pre-rendered venue email (invoice request, booking request or cancellation).
 * Goes through the shared retry + owner-alert chokepoint. Throws on failure.
 * @param opts recipient, optional CC list (comma-separated), Reply-To, and the rendered subject/html/text
 */
export async function sendVenueUsageRequestEmail(opts: {
  to: string
  cc?: string
  replyTo?: string
  subject: string
  html: string
  text: string
}): Promise<void> {
  const { transporter, user } = makeTransporter()
  const churchName = await getChurchName()
  await sendMailWithRetry(transporter, {
    from: mailFrom(churchName, user),
    to: opts.to,
    ...(opts.cc ? { cc: opts.cc } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
  })
}

export async function sendPasswordResetEmail(
  to: string,
  resetUrl: string
): Promise<void> {
  const churchName = await getChurchName()
  const el = React.createElement(PasswordResetEmail, { resetUrl, churchName })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  await sendEmail(to, `Password Reset — ${churchName}`, html, text)
}

export async function sendFamilyUpdateInviteEmail(
  to: string,
  updateUrl: string,
  familyName: string
): Promise<void> {
  const churchName = await getChurchName()
  const tpl = await getEmailTemplate("familyUpdate")
  const vars = { familyName, churchName }
  const el = React.createElement(FamilyUpdateInviteEmail, {
    updateUrl,
    churchName,
    intro: applyVars(tpl.intro, vars),
    body: applyVars(tpl.body, vars),
    signoff: applyVars(tpl.signoff, vars),
  })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  await sendEmail(to, applyVars(tpl.subject, vars), html, text)
}

export async function sendWelcomeEmail(
  to: string,
  opts: { name: string; role: string; setPasswordUrl: string; helpUrl: string }
): Promise<void> {
  const churchName = await getChurchName()
  const tpl = await getEmailTemplate("welcome")
  const vars = { name: opts.name, role: opts.role, churchName }
  const el = React.createElement(WelcomeEmail, {
    setPasswordUrl: opts.setPasswordUrl,
    helpUrl: opts.helpUrl,
    churchName,
    intro: applyVars(tpl.intro, vars),
    body: applyVars(tpl.body, vars),
    signoff: applyVars(tpl.signoff, vars),
  })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  await sendEmail(to, applyVars(tpl.subject, vars), html, text)
}

// Notifies the church secretary that a new public membership application arrived
// (#membership form). No PII in the email body — just a link into the CRM where
// the application can be reviewed. Destination precedence: the admin-set
// `membershipSecretaryEmail` AppSetting, then the MEMBERSHIP_SECRETARY_EMAIL env,
// then the sender address (MAIL_FROM / GMAIL_USER). Silently no-ops if none is configured so a missing destination
// never throws and blocks the public submit action.
export async function sendMembershipNotificationEmail(applicantName: string, pdf?: Buffer): Promise<void> {
  const setting = await prisma.appSetting
    .findUnique({ where: { key: "membershipSecretaryEmail" } })
    .catch(() => null)
  const to =
    (setting?.value?.trim() || undefined) ??
    process.env.MEMBERSHIP_SECRETARY_EMAIL ??
    (senderAddress() || undefined)
  if (!to) return
  const churchName = await getChurchName()
  const reviewUrl = `${process.env.AUTH_URL ?? ""}/memberships`
  const el = React.createElement(MembershipNotificationEmail, { applicantName, reviewUrl, churchName })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  // Attach the completed application PDF so the secretary can read/file it
  // without logging into the CRM. The filename carries the applicant's name.
  const safeName = applicantName.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || "application"
  const attachments = pdf
    ? [{ filename: `membership-${safeName}.pdf`, content: pdf, contentType: "application/pdf" }]
    : undefined
  await sendEmail(to, "New membership application", html, text, attachments)
}

// Sends the new-member welcome letter PDF with a short cover email. `to` may be
// a comma-joined list (sendWelcomeLetter in actions/welcomeLetter.ts re-resolves
// every recipient's email server-side and joins them before calling this).
export async function sendWelcomeLetterEmail(to: string, model: WelcomeLetterModel, pdf: Buffer): Promise<void> {
  const el = React.createElement(WelcomeLetterEmail, {
    greetingName: model.greetingName,
    churchName: model.church.name,
  })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  const safe = model.addresseeName.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || "welcome-letter"
  await sendEmail(to, `Welcome to ${model.church.name}`, html, text, [
    { filename: `welcome-letter-${safe}.pdf`, content: pdf, contentType: "application/pdf" },
  ])
}

export async function sendRegistrationConfirmationEmail(
  to: string,
  data: RegistrationConfirmationData & { ics?: { content: string; filename: string } }
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(RegistrationConfirmationEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    // Event title is organiser-authored (created via the authenticated CRM),
    // not attacker input — safe in the subject. No PII in the subject.
    subject: `Registration confirmed — ${data.eventTitle}`,
    html: await render(el),
    text: await render(el, { plainText: true }),
    ...(data.ics
      ? {
          attachments: [
            { filename: data.ics.filename, content: data.ics.content, contentType: "text/calendar" },
          ],
        }
      : {}),
  })
}

export async function sendEventReminderEmail(
  to: string,
  data: EventReminderData
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(EventReminderEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    // Event title is organiser-authored via the authenticated CRM, not attacker
    // input — safe in the subject. No PII in the subject.
    subject: `Reminder — ${data.eventTitle}`,
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

/**
 * Send one volunteer roster email (assignment notice or reminder) with confirm/decline links.
 * @param to - Recipient email.
 * @param data - Email content.
 */
export async function sendRosterAssignmentEmail(
  to: string,
  data: RosterAssignmentData
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(RosterAssignmentEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    subject: rosterEmailSubject(data),
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

export async function sendPaymentReminderEmail(
  to: string,
  data: PaymentReminderData
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(PaymentReminderEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    // Event title is organiser-authored via the authenticated CRM, not attacker
    // input — safe in the subject. No PII, no amount in the subject.
    subject: `Payment pending — ${data.eventTitle}`,
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

/**
 * Tell a waitlist entrant a seat has opened. Subject carries only the
 * organiser-authored event title: no recipient PII.
 * @param to - Recipient email.
 * @param data - Email content.
 */
export async function sendWaitlistSeatEmail(
  to: string,
  data: WaitlistSeatData
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(WaitlistSeatEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    subject: `A seat is available — ${data.eventTitle}`,
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

/**
 * Send one fundraiser payment reminder. Subject carries only the organiser-authored
 * event title: no amount, no recipient PII.
 * @param to - Recipient email.
 * @param data - Reminder content.
 */
export async function sendFundraiserReminderEmail(
  to: string,
  data: FundraiserReminderData
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(FundraiserReminderEmail, data)
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    subject: `Payment reminder — ${data.eventTitle}`,
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

export async function sendReceiptEmail(to: string, data: ReceiptData): Promise<void> {
  const { transporter, user } = makeTransporter()
  const tpl = await getEmailTemplate("receipt")
  // No description in the subject — it is encrypted-at-rest PII and mail
  // servers/logs store subjects in plaintext. The default subject uses
  // only {transactionId}/{date}; an admin edit cannot add the description.
  const vars = { churchName: data.churchName, transactionId: String(data.transactionId), date: data.date }
  const el = React.createElement(ReceiptEmail, {
    data,
    intro: applyVars(tpl.intro, vars),
    signoff: applyVars(tpl.signoff, vars),
  })
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    subject: applyVars(tpl.subject, vars),
    html: await render(el),
    text: await render(el, { plainText: true }),
  })
}

export async function sendDgrReceiptEmail(
  to: string,
  pdf: Buffer,
  meta: {
    receiptNo: string
    fyLabel: string
    churchName: string
    donorName: string
    churchAbn: string
    churchAddress: string
    churchEmail: string
    issueDate: string
    documentTitle: string
    totalLabel: string
    totalDonationsLabel: string
    coveredPeriod: string
  }
): Promise<void> {
  const { transporter, user } = makeTransporter()
  const tpl = await getEmailTemplate("dgrReceipt")
  const vars = {
    donorName: meta.donorName,
    receiptNo: meta.receiptNo,
    fyLabel: meta.fyLabel,
    churchName: meta.churchName,
  }
  const el = React.createElement(DgrReceiptEmail, {
    churchName: meta.churchName,
    churchAbn: meta.churchAbn,
    churchAddress: meta.churchAddress,
    churchEmail: meta.churchEmail,
    receiptNo: meta.receiptNo,
    fyLabel: meta.fyLabel,
    issueDate: meta.issueDate,
    documentTitle: meta.documentTitle,
    totalLabel: meta.totalLabel,
    totalDonationsLabel: meta.totalDonationsLabel,
    coveredPeriod: meta.coveredPeriod,
    intro: applyVars(tpl.intro, vars),
    body: applyVars(tpl.body, vars),
    signoff: applyVars(tpl.signoff, vars),
  })
  await sendMailWithRetry(transporter, {
    from: mailFrom(meta.churchName, user),
    to,
    subject: applyVars(tpl.subject, vars),
    html: await render(el),
    text: await render(el, { plainText: true }),
    attachments: [{ filename: `${meta.receiptNo}.pdf`, content: pdf, contentType: "application/pdf" }],
  })
}

/**
 * Email an annual giving statement PDF to one recipient.
 * @param to recipient address
 * @param pdf rendered statement PDF
 * @param data covering-email fields (no per-gift detail)
 * @param isExpired optional caller deadline check, evaluated after the email renders and before sending
 * @returns `"expired"` when the deadline passed during rendering (nothing was sent), else `"sent"`
 */
export async function sendGivingStatementEmail(
  to: string,
  pdf: Buffer,
  data: GivingStatementEmailData,
  isExpired?: () => boolean
): Promise<"sent" | "expired"> {
  const { transporter, user } = makeTransporter()
  const el = React.createElement(GivingStatementEmail, { data })
  const html = await render(el)
  const text = await render(el, { plainText: true })
  if (isExpired?.()) return "expired"
  await sendMailWithRetry(transporter, {
    from: mailFrom(data.churchName, user),
    to,
    subject: `Your giving statement — FY ${data.fyLabel}`,
    html,
    text,
    attachments: [{ filename: `giving-statement-${data.fyLabel}.pdf`, content: pdf, contentType: "application/pdf" }],
  })
  return "sent"
}
