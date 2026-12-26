"use server"

import { z } from "zod"
import { headers } from "next/headers"
import { prisma } from "@/lib/prisma"
import { createIssue } from "@/lib/github"
import { verifyTurnstile } from "@/lib/turnstile"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { sendEmail } from "@/lib/email"
import { logAudit } from "@/lib/audit"
import { escapeLine, buildIssueTitle, buildIssueBody, type IssueClientContext } from "@/lib/feedbackIssue"
import type { ActionResultWithSuccess } from "./types"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { zoneLabel } from "@/lib/dates"
import { redactPagePath } from "@/lib/redactPagePath"
import { resolveClientIp } from "@/lib/clientIp"
import { escapeHtml } from "@/lib/escapeHtml"

const RATE_LIMIT = 5
const RATE_WINDOW_MS = 60 * 60 * 1000
/** Site-wide daily cap on public reports (all IPs): bounds issue spam through the church token (AUD-2-05). */
const GLOBAL_DAILY_LIMIT = 100
const GLOBAL_WINDOW_MS = 24 * 60 * 60 * 1000

const guided = (label: string) =>
  z.string().trim().min(1, `${label} is required`).max(500, `${label} is too long`)

const clientSchema = z
  .object({
    userAgent: z.string().max(500, "Too long").optional(),
    language: z.string().max(50, "Too long").optional(),
    viewport: z.string().max(40, "Too long").optional(),
    screen: z.string().max(40, "Too long").optional(),
    dpr: z.number().finite().optional(),
  })
  .optional()

// App-relative pathname only — restrict to safe path chars so nothing can be
// injected into the **Page:** line. `[` and `]` allowed for redacted paths like /venue/[token].
const pageUrl = z.string().regex(/^\/[\w\-./?=&%[\]]*$/, "Invalid page URL").max(300, "Too long").optional()

// Empty string is treated as "not provided"; any non-empty value must be a
// valid email. Bounded length either way.
const reporterEmail = z.union([z.literal(""), z.string().trim().email("Please enter a valid email").max(200, "Too long")]).optional()

const shared = { reporterEmail, pageUrl, turnstileToken: z.string().max(3000, "Too long").optional(), website: z.string().max(200, "Too long").optional(), client: clientSchema }

const BugSchema = z.object({
  type: z.literal("BUG"),
  whatDoing: guided("What you were doing"),
  whatExpected: guided("What you expected"),
  whatHappened: guided("What happened"),
  ...shared,
})
const FeedbackSchema = z.object({
  type: z.literal("FEEDBACK"),
  what: guided("Your feedback"),
  why: z.string().trim().max(500, "Too long").optional(),
  ...shared,
})
const Schema = z.discriminatedUnion("type", [BugSchema, FeedbackSchema])

export type PublicFeedbackInput = z.input<typeof Schema>

async function notifyChurch(opts: {
  typeLabel: string
  summary: string
  // Raw (un-escaped) label/value pairs — the email renders its own HTML, so the
  // markdown-escaped variant built for the GitHub issue must NOT be reused here
  // (parish office would see literal `**` and `\*`).
  details: { label: string; value: string }[]
  contact?: string
  issueNumber: number
  pageUrl: string | null
  timestamp: string
}): Promise<void> {
  const setting = await prisma.appSetting.findUnique({ where: { key: "ownerNotificationEmail" } })
  if (!setting?.value) return

  const kind = opts.typeLabel.toLowerCase()
  const contact = opts.contact ?? "Not provided"
  const rows = [
    `<tr><td style="color:#64748b;padding:6px 16px 6px 0">Reply to</td><td>${escapeHtml(contact)}</td></tr>`,
    `<tr><td style="color:#64748b;padding:6px 16px 6px 0">Page</td><td>${escapeHtml(opts.pageUrl ?? "unknown")}</td></tr>`,
    `<tr><td style="color:#64748b;padding:6px 16px 6px 0">Tracking</td><td>Issue #${opts.issueNumber}</td></tr>`,
    `<tr><td style="color:#64748b;padding:6px 16px 6px 0">Time</td><td>${escapeHtml(opts.timestamp)}</td></tr>`,
  ].join("")
  const detail = opts.details.map((d) => `<p><strong>${escapeHtml(d.label)}:</strong> ${escapeHtml(d.value)}</p>`).join("")
  const subject = `New public ${kind} — ${opts.summary.replace(/[\r\n]+/g, " ").slice(0, 60)}`
  const html = `<p>A visitor submitted ${escapeHtml(kind)} from a public page.</p>${detail}<table style="font-family:Arial,sans-serif;font-size:14px;border-collapse:collapse">${rows}</table>`
  const text = `New public ${kind} from a public page.\n${opts.details.map((d) => `${d.label}: ${d.value}`).join("\n")}\nReply to: ${contact}\nPage: ${opts.pageUrl ?? "unknown"}\nIssue #${opts.issueNumber}\nTime: ${opts.timestamp}`
  await sendEmail(setting.value, subject, html, text)
}

/**
 * Public-page feedback/bug-report submission: validates the input, throttles per client IP,
 * files an issue and emails the church contact.
 * @param input the submitted feedback form fields
 * @returns success, or an error message safe to show the visitor
 */
export async function submitPublicFeedback(input: PublicFeedbackInput): Promise<ActionResultWithSuccess> {
  // Honeypot — silent bots fill the hidden field.
  const website = input.website
  if (typeof website === "string" && website.trim().length > 0) return { error: "Submission failed" }

  const parsed = Schema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const data = parsed.data
  // Defence in depth: the client redacts too, but never trust it. Bearer-token
  // path segments must not reach the GitHub issue or the notification email.
  const safePageUrl = redactPagePath(data.pageUrl) ?? null

  // Real client IP from the trusted reverse proxy (CLIENT_IP_HEADER, else rightmost x-forwarded-for) —
  // never trust caller input for throttling.
  // ip: validated (Turnstile remoteip); rateKey: bucket key (IPv4 or IPv6 /64, else "unknown").
  const { ip, key: rateKey } = resolveClientIp(await headers())

  if (!(await verifyTurnstile(data.turnstileToken, ip))) return { error: "Verification failed. Please try again." }
  const ipCharge = await dbRateLimitCharge(`pubfeedback:ip:${rateKey}`, RATE_LIMIT, RATE_WINDOW_MS)
  if (!ipCharge.allowed)
    return { error: "Too many reports. Please try again later." }
  if (!(await dbRateLimit("pubfeedback:global", GLOBAL_DAILY_LIMIT, GLOBAL_WINDOW_MS))) {
    // Denied by the site-wide cap: give back this visitor's per-IP slot.
    await dbRateLimitRefund(`pubfeedback:ip:${rateKey}`, ipCharge.windowResetAt)
    return { error: "Too many reports. Please try again later." }
  }

  const submittedAt = new Date()
  const timestamp = new Intl.DateTimeFormat(APP_LOCALE, {
    timeZone: APP_TIMEZONE,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(submittedAt) + ` (${zoneLabel(submittedAt)})`

  let summary: string
  let details: { label: string; value: string }[]
  let labels: string[]
  let typeLabel: string
  if (data.type === "BUG") {
    summary = data.whatHappened
    details = [
      { label: "What they were doing", value: data.whatDoing },
      { label: "What they expected", value: data.whatExpected },
      { label: "What happened", value: data.whatHappened },
    ]
    labels = ["bug", "public"]
    typeLabel = "Bug"
  } else {
    summary = data.what
    details = [{ label: "Feedback", value: data.what }]
    if (data.why) details.push({ label: "Why", value: data.why })
    labels = ["enhancement", "public"]
    typeLabel = "Feedback"
  }

  // GitHub issue body: markdown-formatted, values escaped. The email in
  // notifyChurch renders `details` raw as HTML instead.
  const lead = details.map((d) => `**${d.label}:** ${escapeLine(d.value)}`)

  const title = buildIssueTitle(typeLabel, summary)
  const body = buildIssueBody({
    lead,
    reporter: "Public visitor", // never a real identity — issues are collaborator-visible
    type: data.type,
    pageUrl: safePageUrl,
    client: data.client as IssueClientContext | undefined,
    timestamp,
  })

  let issue: { number: number }
  try {
    issue = await createIssue({ title, body, labels })
  } catch {
    // Never surface the caught error text — it can include API/token detail.
    return { error: "Could not send your report. Please try again later." }
  }

  // Local record (type, issue number, client IP; the time is the row's createdAt) so abuse is
  // visible in the audit log without GitHub. Best-effort: logAudit never throws (returns false and
  // logs on failure) so the visitor still succeeds once the issue is filed. Ids/flags only — never the report text or email.
  await logAudit(null, "PUBLIC_FEEDBACK_SUBMITTED", "PublicFeedback", issue.number, { type: data.type, issueNumber: issue.number }, ip ?? undefined)

  const contact = data.reporterEmail && data.reporterEmail.length > 0 ? data.reporterEmail : undefined
  // Fire-and-forget — a mail failure must never affect the visitor's success.
  void notifyChurch({ typeLabel, summary, details, contact, issueNumber: issue.number, pageUrl: safePageUrl, timestamp }).catch(() => {})

  return { success: "Thanks — your report has been sent to the parish office." }
}
