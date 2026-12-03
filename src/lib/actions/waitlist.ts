"use server"

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { canEdit } from "@/lib/roleGuard"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { actorId } from "@/lib/actor"
import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { isValidPgId } from "@/lib/validation"

/** Mark a waitlist entry notified. Editors only. */
export async function markWaitlistNotified(
  waitlistId: number,
  eventId: number,
  notified: boolean,
): Promise<ActionResult> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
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
  let count: number
  try {
    count = await prisma.$transaction(async (tx) => {
      const res = await tx.waitlist.updateMany({
        where: { id: waitlistId, eventId },
        data: { notifiedAt: notified ? new Date() : null },
      })
      if (res.count > 0) await logAuditGuardedTx(tx, actorId(session), "WAITLIST_NOTIFIED", "Waitlist", waitlistId, { eventId })
      return res.count
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "markWaitlistNotified", "Another change was in progress. Please try again.")
    if (audited) return audited
    throw e
  }
  if (count === 0) return { error: "Waitlist entry not found" }
  revalidatePath(`/events/${eventId}/waitlist`)
}
