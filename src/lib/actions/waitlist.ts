"use server"

import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { canEdit } from "@/lib/roleGuard"
import { logAuditGuardedTx, runAuditedValue } from "@/lib/auditGuard"
import { actorId } from "@/lib/actor"
import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { isValidPgId } from "@/lib/validation"
import { requireRoleOnly } from "@/lib/requireRole"

/** Mark a waitlist entry notified. Editors only. */
export async function markWaitlistNotified(
  waitlistId: number,
  eventId: number,
  notified: boolean,
): Promise<ActionResult> {
  const gate = await requireRoleOnly(canEdit)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("events")
  if (off) return off

  // AUD-4-13: server-action args are typed, not checked at runtime.
  if (!isValidPgId(waitlistId) || !isValidPgId(eventId)) return { error: "Waitlist entry not found" }
  if (typeof notified !== "boolean") return { error: "Invalid request" }

  const row = await prisma.waitlist.findUnique({ where: { id: waitlistId }, select: { eventId: true } })
  if (row?.eventId !== eventId) return { error: "Waitlist entry not found" }

  // updateMany: a concurrent resetEventRegistrations can delete the row after
  // the read above; update() would throw P2025 out of the action.
  // The audit row is written in the same transaction as the notified flag.
  const run = await runAuditedValue("markWaitlistNotified", () => prisma.$transaction(async (tx) => {
    const res = await tx.waitlist.updateMany({
      where: { id: waitlistId, eventId },
      data: { notifiedAt: notified ? new Date() : null },
    })
    if (res.count > 0) await logAuditGuardedTx(tx, actorId(session), "WAITLIST_NOTIFIED", "Waitlist", waitlistId, { eventId })
    return res.count
  }))
  if ("error" in run) return run
  if (run.value === 0) return { error: "Waitlist entry not found" }
  revalidatePath(`/events/${eventId}/waitlist`)
}
