"use server"

import { z } from "zod"
import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { prisma } from "@/lib/prisma"
import { createIssue, getIssue } from "@/lib/github"
import { issueStateToStatus, MAX_LISTED_REPORTS } from "@/lib/reportStatus"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { rateLimit } from "@/lib/rateLimit"
import { escapeMarkdown, escapeLine, buildIssueTitle, buildIssueBody } from "@/lib/feedbackIssue"
import type { ReportType } from "@/lib/generated/prisma/enums"
import type { ActionResultWithSuccess } from "./types"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { zoneLabel } from "@/lib/dates"

export type FeedbackResult = ActionResultWithSuccess

const guidedField = (label: string) =>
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

// Client sends an app-relative pathname; restrict to safe path characters so
// arbitrary markdown can't be injected into the **Page:** line.
const pageUrl = z.string().regex(/^\/[\w\-./?=&%]*$/, "Invalid page URL").max(300, "Too long").optional()

const BugSchema = z.object({
  type: z.literal("BUG"),
  whatDoing: guidedField("What you were doing"),
  whatExpected: guidedField("What you expected"),
  whatHappened: guidedField("What happened"),
  pageUrl,
  client: clientSchema,
})

const IdeaSchema = z.object({
  type: z.enum(["FEATURE", "SUGGESTION"]),
  what: guidedField("Your request"),
  why: z.string().trim().max(500, "Too long").optional(),
  pageUrl,
  client: clientSchema,
})

const Schema = z.union([BugSchema, IdeaSchema])

export type FeedbackInput = z.input<typeof Schema>

// Per-user in-memory rate limit: 5 reports / 10 min via the shared limiter.
// Per-replica only — accepted ("lightweight in-memory"); do NOT add Redis.
const RATE_LIMIT = 5
const RATE_WINDOW_MS = 600_000

const LABELS: Record<ReportType, string[]> = {
  BUG: ["bug"],
  FEATURE: ["enhancement"],
  SUGGESTION: ["suggestion"],
}

const TITLE_PREFIX: Record<ReportType, string> = {
  BUG: "Bug",
  FEATURE: "Feature",
  SUGGESTION: "Suggestion",
}

export async function submitFeedback(input: FeedbackInput): Promise<FeedbackResult> {
  const session = await auth()
  if (!session?.user) return { error: "Unauthorized" }

  const parsed = Schema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const userId = actorId(session)
  if (!rateLimit(`feedback:${userId}`, RATE_LIMIT, RATE_WINDOW_MS)) {
    return { error: "Too many reports. Try again later." }
  }

  const data = parsed.data
  const { type, pageUrl, client } = data

  // AUD-5-54: only `user #<id>` goes to GitHub: no name, email or role. Issues are visible to every
  // repo collaborator (and to the world if GITHUB_REPO is ever public), so staff identity stays local.
  const reporter = `user #${userId}`
  const submittedAt = new Date()
  const timestamp = new Intl.DateTimeFormat(APP_LOCALE, {
    timeZone: APP_TIMEZONE,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(submittedAt) + ` (${zoneLabel(submittedAt)})`

  // The list-facing summary + the lead lines of the issue body differ by type.
  let summary: string
  let lead: string[]
  if (data.type === "BUG") {
    summary = data.whatHappened
    lead = [
      `**What they were doing:** ${escapeLine(data.whatDoing)}`,
      `**What they expected:** ${escapeLine(data.whatExpected)}`,
      `**What happened:** ${escapeLine(data.whatHappened)}`,
    ]
  } else {
    summary = data.what
    lead = [`**Request:** ${escapeLine(data.what)}`]
    if (data.why) lead.push(`**Why it helps:** ${escapeLine(data.why)}`)
  }

  const title = buildIssueTitle(TITLE_PREFIX[type], summary)
  const body = buildIssueBody({
    lead,
    reporter,
    type,
    pageUrl: pageUrl ?? null,
    client,
    timestamp,
  })

  let issue: { number: number }
  try {
    issue = await createIssue({ title, body, labels: LABELS[type] })
  } catch {
    // Never surface the caught error text — it can include API/token detail.
    return { error: "Could not file report. Try again later." }
  }

  // The GitHub issue is already filed; the local row and its audit row commit together.
  const failed = await runAuditedWrite("submitFeedback", () => prisma.$transaction(async (tx) => {
    await tx.report.create({
      data: { userId, type, title, summary, issueNumber: issue.number, pageUrl: pageUrl ?? null },
    })
    await logAuditGuardedTx(tx, userId, "FEEDBACK_SUBMITTED", "Report", issue.number, { type, pageUrl })
  }))
  // The issue exists on GitHub already: tell the user so a retry doesn't file a duplicate.
  if (failed) return { error: `Issue #${issue.number} was filed, but the report could not be recorded here. Please don't submit it again; contact an administrator.` }

  return { success: `Reported as issue #${issue.number}` }
}

// Lazily refresh open reports' status from GitHub. Called on the /reports page
// load (the app scales to zero — no scheduler). Only OPEN rows whose status was
// last synced more than STALE_MS ago are polled; RESOLVED/DECLINED are terminal.
// Any GitHub failure is swallowed so the list still renders from the mirror.
const STALE_MS = 60_000
const MAX_SYNCS_PER_LOAD = 20
const SYNC_CONCURRENCY = 5
const SYNC_BUDGET_MS = 3_000
// Report ids with a GitHub poll in flight in this process. A run that outlives
// the page's budget keeps going in the background with syncedAt unchanged, so
// without this an overlapping load would poll the same rows again.
const syncing = new Set<number>()
// Process-wide GitHub poll slots: overlapping loads (and a run still going in
// the background past its budget) share one SYNC_CONCURRENCY cap on the token.
let activeSyncs = 0
const syncWaiters: (() => void)[] = []

/** Runs fn once a process-wide sync slot is free; hands the slot on when done. */
async function withSyncSlot(fn: () => Promise<void>): Promise<void> {
  if (activeSyncs < SYNC_CONCURRENCY) activeSyncs++
  else await new Promise<void>((resolve) => syncWaiters.push(resolve))
  try {
    await fn()
  } finally {
    const next = syncWaiters.shift()
    if (next) next() // slot passes straight to the next waiter
    else activeSyncs--
  }
}

export async function syncMyReports(): Promise<void> {
  // Derive the reporter from the session — never trust a caller-supplied id, or
  // this exposed server action becomes an IDOR / GitHub-rate-limit lever.
  const session = await auth()
  if (!session?.user) return
  const userId = actorId(session)

  const cutoff = new Date(Date.now() - STALE_MS)
  // Only the reports the /reports page lists (its newest MAX_LISTED_REPORTS) —
  // hidden older rows must not spend GitHub calls or delay visible refreshes.
  const listed = await prisma.report.findMany({
    where: { userId },
    select: { id: true, issueNumber: true, status: true, syncedAt: true },
    orderBy: { createdAt: "desc" },
    take: MAX_LISTED_REPORTS,
  })
  // Cap per-load GitHub calls — one API call per row, shared
  // GITHUB_TOKEN rate limit; oldest-synced first so every row is refreshed
  // across loads.
  const stale = listed
    .filter((r) => r.status === "OPEN" && (r.syncedAt === null || r.syncedAt < cutoff) && !syncing.has(r.id))
    .sort((a, b) => (a.syncedAt?.getTime() ?? -Infinity) - (b.syncedAt?.getTime() ?? -Infinity))
    .slice(0, MAX_SYNCS_PER_LOAD)

  // Reserve every selected row now, not when its turn comes: a queued row must
  // not be picked up again by an overlapping load while it waits for a slot.
  for (const r of stale) syncing.add(r.id)

  /** Refreshes one reserved row from GitHub; stale-tolerant, so a failure leaves it as-is. */
  async function syncOne(report: { id: number; issueNumber: number }): Promise<void> {
    try {
      const { state, stateReason } = await getIssue(report.issueNumber)
      await prisma.report.update({
        where: { id: report.id },
        data: { status: issueStateToStatus(state, stateReason), syncedAt: new Date() },
      })
    } catch {
      // Leave the row as-is; a later load retries it.
    } finally {
      syncing.delete(report.id)
    }
  }
  // A few at a time across the process (GitHub discourages bursts of concurrent
  // calls), and the page waits at most SYNC_BUDGET_MS: a slow or hung GitHub
  // (each call may take up to its 5 s timeout) must not hold the list. Calls
  // still queued or in flight finish in the background and show fresh next load.
  const work = Promise.all(stale.map((r) => withSyncSlot(() => syncOne(r))))
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, SYNC_BUDGET_MS) })
  await Promise.race([work, budget])
  clearTimeout(timer)
}
