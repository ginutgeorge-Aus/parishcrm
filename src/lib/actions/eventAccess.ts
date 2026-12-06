"use server"

// Event access-delegation actions: sharing a token-gated volunteer view and
// assigning EVENT_ORGANISER accounts to an event. Split out of event.ts
// to keep the core CRUD module small — these are "who can see/manage this event"
// concerns, distinct from create/update/delete/publish.

import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { canEdit } from "@/lib/roleGuard"
import { logAuditGuardedTx, auditTxErrorResult, runAuditedWrite, runAuditedValue } from "@/lib/auditGuard"
import { isValidPgId, isP2002 } from "@/lib/validation"
import { generateVolunteerToken } from "@/lib/volunteerToken"
import { hashToken } from "@/lib/tokenHash"
import { isEventEnded } from "@/lib/eventClose"
import { UserRole } from "@/lib/generated/prisma/enums"

import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"

export type VolunteerTokenResult = { error: string } | { token: string | null }

const ENDED_ERROR = "The event is over, so a volunteer link would not work. Turn the view off instead."

/**
 * Refuse to mint a crew link for an ended event: the crew page 404s once the event is over
 * (AUD-4-14), so a new link would look live to staff but never open. The crew page still enforces
 * the expiry itself, so an end date edited after this read cannot expose data.
 * @param id event id
 * @returns the ended-event error, or null when the event is not over (or missing: the write reports that)
 */
async function endedEventError(id: number): Promise<{ error: string } | null> {
  const ev = await prisma.event.findUnique({ where: { id }, select: { date: true, endDate: true } })
  // No `date` = recurring event, which never ends here (see isEventEnded).
  return ev?.date && isEventEnded({ date: ev.date, endDate: ev.endDate ?? null }) ? { error: ENDED_ERROR } : null
}

/**
 * Turn the volunteer view on: mint a fresh token and store its digest, only while no token exists.
 * Only a digest is stored, so an existing link cannot be shown again. The write is conditional on the
 * token still being null, so the loser of a race (a stale tab, two concurrent enables) gets the
 * already-on error instead of replacing the live shared link. The VOLUNTEER_VIEW_ENABLED audit row is
 * written in the same transaction as the token.
 * @param id event id
 * @param actor acting user id (for the audit row)
 * @returns the plaintext token (shown once) or an error result
 */
async function mintVolunteerToken(id: number, actor: number | null): Promise<{ token: string } | { error: string }> {
  const token = generateVolunteerToken()
  const count = await prisma.$transaction(async (tx) => {
    const res = await tx.event.updateMany({ where: { id, volunteerToken: null }, data: { volunteerToken: hashToken(token) } })
    if (res.count > 0) await logAuditGuardedTx(tx, actor, "VOLUNTEER_VIEW_ENABLED", "Event", id, {})
    return res.count
  })
  if (count > 0) return { token }
  // Re-read the token: another editor may have turned the view off since the conditional write
  // missed. Never retry the write, that could undo their disable.
  const current = await prisma.event.findUnique({ where: { id }, select: { id: true, volunteerToken: true } })
  if (!current) return { error: "Event not found" }
  return { error: current.volunteerToken ? "Volunteer view is already on. Reload the page." : "Volunteer view changed in the meantime. Reload the page." }
}

/**
 * Enable → mint a fresh token and return it once (only a digest is stored); NOT idempotent: it errors
 * when a token already exists, so a stale tab cannot replace a live link. Disable → null the token so
 * the shared link 404s. canEdit-gated.
 * @param id event id
 * @param enabled true to turn the volunteer view on, false to turn it off
 */
export async function setVolunteerView(id: number, enabled: boolean): Promise<VolunteerTokenResult> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }
  if (typeof enabled !== "boolean") return { error: "Invalid request" } // AUD-4-13

  let token: string | null = null
  if (enabled) {
    const ended = await endedEventError(id)
    if (ended) return ended
    const run =await runAuditedValue("setVolunteerView", () => mintVolunteerToken(id, actorId(session)))
    if ("error" in run) return run
    if ("error" in run.value) return run.value
    token = run.value.token
  } else {
    // One updateMany by id (no existence pre-check): a delete racing the write yields count 0 and
    // "Event not found", not a thrown P2025 shown as a retryable error.
    // The VOLUNTEER_VIEW_DISABLED audit row commits with the token wipe.
    const run = await runAuditedValue("setVolunteerView", () => prisma.$transaction(async (tx) => {
      const res = await tx.event.updateMany({ where: { id }, data: { volunteerToken: null } })
      if (res.count > 0) await logAuditGuardedTx(tx, actorId(session), "VOLUNTEER_VIEW_DISABLED", "Event", id, {})
      return res.count
    }))
    if ("error" in run) return run
    if (run.value === 0) return { error: "Event not found" }
  }
  revalidatePath(`/events/${id}/registrations`)
  return { token }
}

/**
 * Mint a fresh token, invalidating any previously-shared link. Only while the view is on: the write
 * is conditional on a non-null token, so a stale tab cannot re-enable a link someone turned off.
 * canEdit-gated.
 * @param id event id
 */
export async function regenerateVolunteerToken(id: number): Promise<VolunteerTokenResult> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }
  const ended = await endedEventError(id)
  if (ended) return ended

  const token = generateVolunteerToken()
  // The VOLUNTEER_VIEW_REGENERATED audit row commits with the new token digest.
  const run = await runAuditedValue("regenerateVolunteerToken", () => prisma.$transaction(async (tx) => {
    const res = await tx.event.updateMany({
      where: { id, volunteerToken: { not: null } },
      data: { volunteerToken: hashToken(token) },
    })
    if (res.count > 0) await logAuditGuardedTx(tx, actorId(session), "VOLUNTEER_VIEW_REGENERATED", "Event", id, {})
    return res.count
  }))
  if ("error" in run) return run
  if (run.value === 0) {
    // Re-read the token: another editor may have turned the view on since the conditional write
    // missed. Never retry, that would replace the link they just issued.
    const current = await prisma.event.findUnique({ where: { id }, select: { id: true, volunteerToken: true } })
    if (!current) return { error: "Event not found" }
    return { error: current.volunteerToken ? "Volunteer view changed in the meantime. Reload the page." : "Volunteer view is off. Reload the page." }
  }
  revalidatePath(`/events/${id}/registrations`)
  return { token }
}

/**
 * Assign / unassign an EVENT_ORGANISER to an event. canEdit-gated. Idempotent: the unique
 * (eventId,userId) makes a duplicate add a no-op via catch; remove uses deleteMany so a missing
 * link is a silent success.
 */
export async function addEventManager(eventId: number, userId: number): Promise<ActionResult> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(eventId) || !isValidPgId(userId)) return { error: "Invalid input" }

  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } })
  if (!event) return { error: "Event not found" }
  // findFirst (not findUnique) so we can exclude soft-deleted organisers
  // — an archived user must not be assignable even if its id is passed directly.
  const user = await prisma.user.findFirst({ where: { id: userId, archivedAt: null }, select: { id: true, role: true } })
  if (!user) return { error: "User not found" }
  if (user.role !== UserRole.EVENT_ORGANISER) return { error: "User is not an event organiser" }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.eventManager.create({ data: { eventId, userId } })
      await logAuditGuardedTx(tx, actorId(session), "EVENT_MANAGER_ADDED", "Event", eventId, { targetUserId: userId })
    })
  } catch (e) {
    const audited = auditTxErrorResult(e, "addEventManager", "Another change was in progress. Please try again.")
    if (audited) return audited
    // Duplicate assignment (unique eventId_userId) — treat as success (no mutation, so no audit row).
    if (!isP2002(e)) throw e
  }
  revalidatePath(`/events/${eventId}/registrations`)
}

/** Remove an organiser from an event. Editors only. */
export async function removeEventManager(eventId: number, userId: number): Promise<ActionResult> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(eventId) || !isValidPgId(userId)) return { error: "Invalid input" }

  const failed = await runAuditedWrite("removeEventManager", () => prisma.$transaction(async (tx) => {
    await tx.eventManager.deleteMany({ where: { eventId, userId } })
    await logAuditGuardedTx(tx, actorId(session), "EVENT_MANAGER_REMOVED", "Event", eventId, { targetUserId: userId })
  }))
  if (failed) return failed
  revalidatePath(`/events/${eventId}/registrations`)
}

// EVENT_ORGANISER accounts available to assign. canEdit-gated (read).
export async function listAssignableOrganisers(): Promise<{ id: number; name: string; email: string }[]> {
  const session = await auth()
  if (!canEdit(session?.user?.role)) return []
  return prisma.user.findMany({
    where: { role: UserRole.EVENT_ORGANISER, archivedAt: null }, // exclude soft-deleted
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  })
}
