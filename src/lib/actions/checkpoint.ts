"use server"

import { z } from "zod"
import { revalidatePath } from "next/cache"
import { requireRoleOnly } from "@/lib/requireRole"
import { prisma } from "@/lib/prisma"
import { isAdmin } from "@/lib/roleGuard"
import { findCheckpoint } from "@/lib/testCheckpoints"
import { createIssue } from "@/lib/github"
import { escapeMarkdown } from "@/lib/feedbackIssue"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import type { ActionResultWithSuccess } from "./types"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { zoneLabel } from "@/lib/dates"

const noteSchema = z.string().trim().min(1, "A note is required").max(500, "Note is too long")

/** Record a checkpoint as verified working by the acting admin. ADMIN only. */
export async function markWorking(checkpointId: string): Promise<ActionResultWithSuccess> {
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate

  const checkpoint = findCheckpoint(checkpointId)
  if (!checkpoint) return { error: "Unknown checkpoint" }

  const userId = Number.parseInt(session!.user!.id, 10)
  if (Number.isNaN(userId)) return { error: "Unauthorized" }
  const now = new Date()
  const failed = await runAuditedWrite("markWorking", () => prisma.$transaction(async (tx) => {
    await tx.checkpointResult.upsert({
      where: { checkpointId },
      create: { checkpointId, status: "WORKING", testedById: userId, testedAt: now },
      update: { status: "WORKING", testedById: userId, testedAt: now },
    })
    await logAuditGuardedTx(tx, userId, "CHECKPOINT_VERIFIED", "CheckpointResult", undefined, { checkpointId })
  }))
  if (failed) return failed
  revalidatePath("/verify")
  return { success: "Marked working" }
}

/** Record a checkpoint as broken and file a GitHub issue with the note. ADMIN only. */
export async function markBroken(
  checkpointId: string,
  note: string,
): Promise<ActionResultWithSuccess> {
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate

  const checkpoint = findCheckpoint(checkpointId)
  if (!checkpoint) return { error: "Unknown checkpoint" }

  const parsedNote = noteSchema.safeParse(note)
  if (!parsedNote.success) return { error: parsedNote.error.issues[0].message }
  const cleanNote = parsedNote.data

  const userId = Number.parseInt(session!.user!.id, 10)
  if (Number.isNaN(userId)) return { error: "Unauthorized" }
  const reporter = `${escapeMarkdown(session!.user!.name ?? "Unknown")} (${session!.user!.role}, user #${userId})`
  const submittedAt = new Date()
  const timestamp = new Intl.DateTimeFormat(APP_LOCALE, {
    timeZone: APP_TIMEZONE,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(submittedAt) + ` (${zoneLabel(submittedAt)})`

  const title = `Bug: [${escapeMarkdown(checkpoint.area)}] ${[...checkpoint.title].slice(0, 60).join("")}`
  const body = [
    `**Checkpoint failed:** ${escapeMarkdown(checkpoint.title)}`,
    `**What's broken:** ${escapeMarkdown(cleanNote)}`,
    "",
    "<details><summary>Technical details</summary>",
    "",
    `- Checkpoint: ${escapeMarkdown(checkpoint.id)} (${escapeMarkdown(checkpoint.version)})`,
    `- Steps to verify: ${escapeMarkdown(checkpoint.steps)}`,
    `- Reported by: ${reporter}`,
    `- Page: /verify`,
    `- Submitted: ${timestamp}`,
    "</details>",
  ].join("\n")

  let issue: { number: number }
  try {
    issue = await createIssue({ title, body, labels: ["bug"] })
  } catch {
    // Never surface the caught text — it can include API/token detail.
    return { error: "Could not file the bug. Try again later." }
  }

  const now = new Date()
  // The GitHub issue is already filed; the local rows and their audit row commit together.
  const failed = await runAuditedWrite("markBroken", () => prisma.$transaction(async (tx) => {
    await tx.report.create({
      data: {
        userId,
        type: "BUG",
        title,
        summary: cleanNote,
        issueNumber: issue.number,
        pageUrl: "/verify",
      },
    })
    await tx.checkpointResult.upsert({
      where: { checkpointId },
      create: {
        checkpointId,
        status: "BROKEN",
        testedById: userId,
        testedAt: now,
        issueNumber: issue.number,
        note: cleanNote,
      },
      update: {
        status: "BROKEN",
        testedById: userId,
        testedAt: now,
        issueNumber: issue.number,
        note: cleanNote,
      },
    })
    await logAuditGuardedTx(tx, userId, "CHECKPOINT_FAILED", "Report", issue.number, { checkpointId })
  }))
  // The issue exists on GitHub already: tell the user so a retry doesn't file a duplicate.
  if (failed) return { error: `Issue #${issue.number} was filed, but the result could not be recorded here. Please don't mark it again; contact an administrator.` }
  revalidatePath("/verify")
  return { success: `Filed as issue #${issue.number}` }
}
