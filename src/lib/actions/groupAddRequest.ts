"use server"

// Group leader add-requests. A leader (EVENT_ORGANISER linked via
// GroupLeaderAccess) cannot add people directly: they file a request, and
// staff (canManageGroups) approve or reject it on the approvals page.
// Approve creates the membership; reject does not. Every request, approval,
// rejection writes its audit row in the same transaction.

import { revalidatePath } from "next/cache"
import { z } from "zod"
import type { Session } from "next-auth"
import { actorId } from "@/lib/actor"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { logAuditTx } from "@/lib/audit"
import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { canEditOrOrganise, canManageGroups } from "@/lib/roleGuard"
import { isGroupLeaderLogin } from "@/lib/groupAccess"
import { isP2002 } from "@/lib/validation"
import { GroupAddRequestInput } from "@/lib/groupAddRequests"
import type { ActionResultWithSuccess } from "./types"

const ENTITY = "Group"
const UNAUTHORIZED = "Unauthorized"
const GROUP_GONE = "Group not found"
const PERSON_GONE = "Person not found"
const OTHER_LEADER_PENDING = "Another leader has already requested this person. Staff will review it."
const REQUEST_GONE = "Request not found or already decided"

type Decision = { error: string } | { groupId: number; personId: number }

/** Lock a live group row (FOR SHARE) so a concurrent archive waits. */
async function lockLiveGroup(tx: Prisma.TransactionClient, groupId: number): Promise<boolean> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Group" WHERE id = ${groupId} AND "archivedAt" IS NULL FOR SHARE`
  return rows.length > 0
}

/** Lock a live person row (FOR SHARE) so a concurrent archive waits. */
async function lockLivePerson(tx: Prisma.TransactionClient, personId: number): Promise<boolean> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Person" WHERE id = ${personId} AND "archivedAt" IS NULL FOR SHARE`
  return rows.length > 0
}

/** Revalidate every view a request change touches; `/groups` carries member counts. */
function revalidateRequests(groupId: number) {
  revalidatePath("/memberships")
  revalidatePath("/groups")
  revalidatePath("/my-groups")
  revalidatePath(`/my-groups/${groupId}`)
  revalidatePath(`/groups/${groupId}`)
}

/** The validated numeric actor id, or null for a malformed session (fail closed). */
function actorOrNull(session: Session): number | null {
  try {
    return actorId(session)
  } catch {
    return null
  }
}

/**
 * Leader files a request to add a person to a group they lead. Staff add
 * directly (addGroupMember), so a manager gets an error here. Already a
 * member, or a pending request exists = success without a second row (a
 * different message when another leader's request is the pending one).
 */
export async function requestGroupMember(groupId: number, personId: number): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canEditOrOrganise, blockInDemo: true, args: z.tuple([pgIdArg, pgIdArg]) },
    [groupId, personId],
    async ({ session }, [gid, pid]): Promise<ActionResultWithSuccess> => {
      const actor = actorOrNull(session)
      if (actor === null) return { error: UNAUTHORIZED }
      if (canManageGroups(session.user?.role)) return { error: "Staff can add members directly" }
      // Per-group check: the leader link, never the role alone.
      if (!(await isGroupLeaderLogin(actor, gid))) return { error: UNAUTHORIZED }
      const data = GroupAddRequestInput.parse({ groupId: gid, personId: pid })

      try {
        const result = await prisma.$transaction(async (tx) => {
          if (!(await lockLiveGroup(tx, data.groupId))) return GROUP_GONE
          if (!(await lockLivePerson(tx, data.personId))) return PERSON_GONE
          const member = await tx.groupMember.findUnique({ where: { groupId_personId: data }, select: { id: true } })
          if (member) return null
          const row = await tx.groupAddRequest.create({ data: { ...data, requestedById: actor }, select: { id: true } })
          await logAuditTx(tx, actor, "GROUP_ADD_REQUESTED", ENTITY, data.groupId, { requestId: row.id, personId: data.personId })
          return null
        })
        if (result) return { error: result }
      } catch (e) {
        // Partial unique index: a pending request for this pair already exists.
        if (!isP2002(e)) throw e
        const existing = await prisma.groupAddRequest.findFirst({
          where: { groupId: data.groupId, personId: data.personId, status: "PENDING" },
          select: { requestedById: true },
        })
        // Another leader's request is invisible to this leader: say so instead of "sent".
        if (existing && existing.requestedById !== actor) return { success: OTHER_LEADER_PENDING }
      }
      revalidateRequests(data.groupId)
      return { success: "Request sent for approval" }
    },
  )
}

/** Approve a pending request: creates the membership and marks it APPROVED, in one transaction. */
export async function approveGroupAddRequest(requestId: number): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canManageGroups, blockInDemo: true, args: z.tuple([pgIdArg]) },
    [requestId],
    async ({ session }, [id]): Promise<ActionResultWithSuccess> => {
      const actor = actorOrNull(session)
      if (actor === null) return { error: UNAUTHORIZED }
      const out: Decision = await prisma.$transaction(async (tx): Promise<Decision> => {
        const req = await tx.groupAddRequest.findFirst({ where: { id, status: "PENDING" }, select: { groupId: true, personId: true } })
        if (!req) return { error: REQUEST_GONE }
        if (!(await lockLiveGroup(tx, req.groupId))) return { error: GROUP_GONE }
        if (!(await lockLivePerson(tx, req.personId))) return { error: PERSON_GONE }
        // Status-guarded claim: a concurrent decision leaves count 0.
        const claimed = await tx.groupAddRequest.updateMany({
          where: { id, status: "PENDING" },
          data: { status: "APPROVED", decidedAt: new Date(), decidedById: actor },
        })
        if (claimed.count === 0) return { error: REQUEST_GONE }
        await tx.groupMember.createMany({ data: [{ groupId: req.groupId, personId: req.personId }], skipDuplicates: true })
        await logAuditTx(tx, actor, "GROUP_ADD_APPROVED", ENTITY, req.groupId, { requestId: id, personId: req.personId })
        return { groupId: req.groupId, personId: req.personId }
      })
      if ("error" in out) return { error: out.error }
      revalidateRequests(out.groupId)
      revalidatePath(`/people/${out.personId}`)
      return { success: "Approved" }
    },
  )
}

/** Reject a pending request. No membership is created; the leader sees status only. */
export async function rejectGroupAddRequest(requestId: number): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canManageGroups, blockInDemo: true, args: z.tuple([pgIdArg]) },
    [requestId],
    async ({ session }, [id]): Promise<ActionResultWithSuccess> => {
      const actor = actorOrNull(session)
      if (actor === null) return { error: UNAUTHORIZED }
      const out: Decision = await prisma.$transaction(async (tx): Promise<Decision> => {
        const req = await tx.groupAddRequest.findFirst({ where: { id, status: "PENDING" }, select: { groupId: true, personId: true } })
        if (!req) return { error: REQUEST_GONE }
        const claimed = await tx.groupAddRequest.updateMany({
          where: { id, status: "PENDING" },
          data: { status: "REJECTED", decidedAt: new Date(), decidedById: actor },
        })
        if (claimed.count === 0) return { error: REQUEST_GONE }
        await logAuditTx(tx, actor, "GROUP_ADD_REJECTED", ENTITY, req.groupId, { requestId: id, personId: req.personId })
        return { groupId: req.groupId, personId: req.personId }
      })
      if ("error" in out) return { error: out.error }
      revalidateRequests(out.groupId)
      return { success: "Rejected" }
    },
  )
}
