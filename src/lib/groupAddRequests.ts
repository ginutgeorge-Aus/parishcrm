import "server-only"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import type { GroupAddRequestStatus } from "@/lib/generated/prisma/enums"

/** Requests shown per list (a defensive cap). */
export const GROUP_ADD_REQUEST_LIST_LIMIT = 200

/** Ids are positive 32-bit ints (Postgres SERIAL). */
const pgId = z.number().int().positive().max(2_147_483_647)

export const GroupAddRequestInput = z.object({ groupId: pgId, personId: pgId })

/** What a leader sees of their own request: who, and the status. No reason, no contact data. */
export type MyGroupAddRequest = {
  id: number
  personName: string
  familyName: string
  status: GroupAddRequestStatus
  createdAt: Date
}

/** A pending request as an approver sees it. */
export type PendingGroupAddRequest = {
  id: number
  groupId: number
  groupName: string
  personName: string
  familyName: string
  requestedByName: string
  createdAt: Date
}

/**
 * One leader's own requests for one group, newest first. Status only: the
 * decider and any reason are never selected.
 * @param userId the requesting login
 * @param groupId the group
 */
export async function listMyGroupAddRequests(userId: number, groupId: number): Promise<MyGroupAddRequest[]> {
  const rows = await prisma.groupAddRequest.findMany({
    where: { requestedById: userId, groupId },
    select: {
      id: true, status: true, createdAt: true,
      person: { select: { firstName: true, lastName: true, family: { select: { name: true } } } },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  })
  return rows.map((r) => ({
    id: r.id, status: r.status, createdAt: r.createdAt,
    personName: `${r.person.firstName} ${r.person.lastName}`, familyName: r.person.family.name,
  }))
}

/**
 * Pending requests for live groups and live people, oldest first, for the
 * approvals page. Caller must have checked the approver role.
 */
export async function listPendingGroupAddRequests(): Promise<PendingGroupAddRequest[]> {
  const rows = await prisma.groupAddRequest.findMany({
    where: { status: "PENDING", group: { archivedAt: null }, person: { archivedAt: null } },
    select: {
      id: true, createdAt: true,
      group: { select: { id: true, name: true } },
      person: { select: { firstName: true, lastName: true, family: { select: { name: true } } } },
      requestedBy: { select: { name: true } },
    },
    orderBy: { createdAt: "asc" },
    take: GROUP_ADD_REQUEST_LIST_LIMIT,
  })
  return rows.map((r) => ({
    id: r.id, createdAt: r.createdAt, groupId: r.group.id, groupName: r.group.name,
    personName: `${r.person.firstName} ${r.person.lastName}`, familyName: r.person.family.name,
    requestedByName: r.requestedBy.name,
  }))
}
