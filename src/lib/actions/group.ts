"use server"

// Groups & ministries (#303) writes. View = canViewGroups (pages). Group
// create/edit/archive/restore and leader-login assignment = canManageGroups.
// Membership changes = canManageGroupMembers: group managers on any group,
// EVENT_ORGANISER only on groups linked to their login (GroupLeaderAccess).
// Every mutation writes its audit row with logAuditTx inside the same
// transaction, so a change never commits without its history.

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { z } from "zod"
import { requireRole, type RoleGranted } from "@/lib/requireRole"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { actorId } from "@/lib/actor"
import { logAuditTx } from "@/lib/audit"
import { assertNotDemo } from "@/lib/demoMode"
import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { UserRole } from "@/lib/generated/prisma/enums"
import { canEditOrOrganise, canManageGroups } from "@/lib/roleGuard"
import { canManageGroupMembers } from "@/lib/groupAccess"
import { rateLimit } from "@/lib/rateLimit"
import { featureGuard } from "@/lib/featureFlags"
import { isP2002, isValidPgId } from "@/lib/validation"
import { GroupFormSchema, MemberFieldsSchema, MIN_PERSON_SEARCH, MIN_ORGANISER_PERSON_SEARCH, PERSON_SEARCH_LIMIT } from "@/lib/groups"
import type { ActionResult, ActionResultWithSuccess } from "./types"

const ENTITY = "Group"
const UNAUTHORIZED = "Unauthorized"
const GROUP_GONE = "Group not found"
const PERSON_GONE = "Person not found"
const ALREADY_MEMBER = "already-member"
const ALREADY_REQUESTED = "already-requested"
const REQUEST_GONE = "Request not found or already decided"
/** Candidate searches allowed per user per minute (a name-by-name crawl of the member list is the abuse). */
const SEARCH_LIMIT = 30
const SEARCH_WINDOW_MS = 60_000
const TOO_MANY_SEARCHES = "Too many searches. Wait a minute and try again."
const DUPLICATE_NAME = "A group with this name already exists (it may be archived)"

type Guard = { error: string } | RoleGranted
type MemberGuard = { error: string } | (RoleGranted & { staff: boolean })

/** A person a group editor may add, as shown in the search results. */
export type GroupCandidate = { id: number; name: string; familyName: string }

/** Demo block + group-manager role. Module-private ("use server" exports must be async actions). */
async function manager(): Promise<Guard> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canManageGroups)
  return gate
}

/**
 * Demo block, coarse role check (DB-free), valid id, then the per-group check:
 * managers pass for any group, an organiser only for a group linked to them.
 * `staff` is true for a group manager (adds go straight in, not via a request).
 */
async function memberEditor(groupId: number): Promise<MemberGuard> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canEditOrOrganise)
  if ("error" in gate) return gate
  const role = gate.session.user?.role
  if (!isValidPgId(groupId)) return { error: "Invalid group" }
  if (!(await canManageGroupMembers(gate.actor, groupId, role))) return { error: UNAUTHORIZED }
  return { ...gate, staff: canManageGroups(role) }
}

/**
 * Take FOR SHARE on the live group row, so a concurrent archive (an UPDATE
 * needing the row lock) waits until this transaction commits. False when the
 * group is missing or archived.
 */
async function lockLiveGroup(tx: Prisma.TransactionClient, groupId: number): Promise<boolean> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Group" WHERE id = ${groupId} AND "archivedAt" IS NULL FOR SHARE`
  return rows.length > 0
}

/** Parse the group form; returns the data or the first validation message. */
function parseGroupForm(formData: FormData): { error: string } | { data: z.output<typeof GroupFormSchema> } {
  const parsed = GroupFormSchema.safeParse({
    name: formData.get("name") ?? "",
    category: formData.get("category") ?? "",
    description: formData.get("description") ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }
  return { data: parsed.data }
}

/** Revalidate every page that shows this group's membership. */
function revalidateGroup(groupId: number, personId?: number) {
  revalidatePath("/groups")
  revalidatePath(`/groups/${groupId}`)
  revalidatePath("/my-groups")
  revalidatePath(`/my-groups/${groupId}`)
  if (personId) revalidatePath(`/people/${personId}`)
}

/** Create a group, then go to it. canManageGroups-gated. */
export async function createGroup(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await manager()
  if ("error" in g) return { error: g.error }
  const form = parseGroupForm(formData)
  if ("error" in form) return { error: form.error }

  let id: number
  try {
    id = await prisma.$transaction(async (tx) => {
      const row = await tx.group.create({ data: form.data, select: { id: true } })
      await logAuditTx(tx, g.actor, "GROUP_CREATED", ENTITY, row.id, { category: form.data.category })
      return row.id
    })
  } catch (e) {
    if (isP2002(e)) return { error: DUPLICATE_NAME }
    throw e
  }
  revalidatePath("/groups")
  redirect(`/groups/${id}`)
}

/** Edit a live group's name, category and description. canManageGroups-gated. */
export async function updateGroup(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await manager()
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(id)) return { error: "Invalid group" }
  const form = parseGroupForm(formData)
  if ("error" in form) return { error: form.error }

  try {
    const count = await prisma.$transaction(async (tx) => {
      const r = await tx.group.updateMany({ where: { id, archivedAt: null }, data: form.data })
      if (r.count > 0) await logAuditTx(tx, g.actor, "GROUP_UPDATED", ENTITY, id, { category: form.data.category })
      return r.count
    })
    if (count === 0) return { error: GROUP_GONE }
  } catch (e) {
    if (isP2002(e)) return { error: DUPLICATE_NAME }
    throw e
  }
  revalidateGroup(id)
  redirect(`/groups/${id}`)
}

/**
 * Archive (or restore) a group. Archived groups drop out of the list and the
 * organiser portal but keep their members. canManageGroups-gated.
 */
async function setArchived(id: number, archive: boolean): Promise<ActionResult> {
  const g = await manager()
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(id)) return { error: "Invalid group" }
  const count = await prisma.$transaction(async (tx) => {
    const r = await tx.group.updateMany({
      where: { id, archivedAt: archive ? null : { not: null } },
      data: { archivedAt: archive ? new Date() : null },
    })
    if (r.count > 0) await logAuditTx(tx, g.actor, archive ? "GROUP_ARCHIVED" : "GROUP_RESTORED", ENTITY, id)
    return r.count
  })
  // Already archived/restored by someone else: no row changed, no audit.
  if (count === 0) return { error: GROUP_GONE }
  revalidateGroup(id)
}

/** Archive a live group. canManageGroups-gated. */
export async function archiveGroup(id: number): Promise<ActionResult> {
  return setArchived(id, true)
}

/** Restore an archived group. canManageGroups-gated. */
export async function restoreGroup(id: number): Promise<ActionResult> {
  return setArchived(id, false)
}

/**
 * Search live people by name to add to a group (not already members). Names
 * and family name only, never contact details, so a linked organiser sees no
 * more than they need. Gated like the membership actions.
 */
export async function searchGroupCandidates(groupId: number, query: string): Promise<{ error: string } | { people: GroupCandidate[] }> {
  const g = await memberEditor(groupId)
  if ("error" in g) return { error: g.error }
  const q = typeof query === "string" ? query.trim().slice(0, 100) : ""
  // A leader's add is only a request, so their search is narrower: longer query, no family name.
  const staff = g.staff
  if (q.length < (staff ? MIN_PERSON_SEARCH : MIN_ORGANISER_PERSON_SEARCH)) return { people: [] }
  // A retained organiser link must not search for an archived group.
  const live = await prisma.group.findFirst({ where: { id: groupId, archivedAt: null }, select: { id: true } })
  if (!live) return { error: GROUP_GONE }
  if (!await rateLimit(`group-search:${g.actor}`, SEARCH_LIMIT, SEARCH_WINDOW_MS)) return { error: TOO_MANY_SEARCHES }
  const terms = q.split(/\s+/).slice(0, 3)
  const people = await prisma.person.findMany({
    where: {
      archivedAt: null,
      groupMemberships: { none: { groupId } },
      ...(staff ? {} : { groupMemberRequests: { none: { groupId } } }),
      AND: terms.map((t) => ({
        OR: [
          { firstName: { contains: t, mode: "insensitive" as const } },
          { lastName: { contains: t, mode: "insensitive" as const } },
        ],
      })),
    },
    select: { id: true, firstName: true, lastName: true, family: { select: { name: true } } },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    take: PERSON_SEARCH_LIMIT,
  })
  return { people: people.map((p) => ({ id: p.id, name: `${p.firstName} ${p.lastName}`, familyName: staff ? p.family.name : "" })) }
}

/**
 * Lock the live group (FOR SHARE) and the live person (FOR UPDATE), so a concurrent
 * archive (an UPDATE on either row) waits for this transaction. The exclusive person
 * lock also serializes direct adds, request creation and approval for the same
 * person: FOR SHARE locks do not conflict, so a leader's membership check could
 * otherwise run before an approval commits and then recreate a request. Returns an
 * error message or null. When either is gone, any pending request for the pair
 * is deleted: it could never be approved and would otherwise stay stuck.
 */
async function lockGroupAndPerson(tx: Prisma.TransactionClient, groupId: number, personId: number): Promise<string | null> {
  if (!(await lockLiveGroup(tx, groupId))) {
    await tx.groupMemberRequest.deleteMany({ where: { groupId, personId } })
    return GROUP_GONE
  }
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const person = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Person" WHERE id = ${personId} AND "archivedAt" IS NULL FOR UPDATE`
  if (person.length === 0) {
    await tx.groupMemberRequest.deleteMany({ where: { groupId, personId } })
    return PERSON_GONE
  }
  return null
}

/**
 * Add a live person to a live group as a MEMBER (insert in the caller's tx,
 * locks on group and person). Returns an error message or null. Already a
 * member = null with no audit row. Any pending request for the pair is cleared.
 */
async function insertMemberTx(
  tx: Prisma.TransactionClient, actor: RoleGranted["actor"], groupId: number, personId: number,
): Promise<string | null> {
  const gone = await lockGroupAndPerson(tx, groupId, personId)
  if (gone) return gone
  await insertLockedMember(tx, actor, groupId, personId)
  return null
}

/** Insert step of {@link insertMemberTx}; the caller already holds the group and person locks. */
async function insertLockedMember(
  tx: Prisma.TransactionClient, actor: RoleGranted["actor"], groupId: number, personId: number,
): Promise<void> {
  // skipDuplicates (ON CONFLICT DO NOTHING) avoids a P2002 aborting the tx.
  const { count } = await tx.groupMember.createMany({ data: [{ groupId, personId }], skipDuplicates: true })
  if (count > 0) await logAuditTx(tx, actor, "GROUP_MEMBER_ADDED", ENTITY, groupId, { personId })
  await tx.groupMemberRequest.deleteMany({ where: { groupId, personId } })
}

/**
 * Add a live person to a live group as a MEMBER. Group managers add directly.
 * A linked organiser only files a request (staff approve it), so a leader
 * cannot pull any parishioner into a group they can email (#3312).
 * Already a member = success.
 */
export async function addGroupMember(groupId: number, personId: number): Promise<ActionResultWithSuccess> {
  const g = await memberEditor(groupId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }

  if (g.staff) {
    const result = await prisma.$transaction((tx) => insertMemberTx(tx, g.actor, groupId, personId))
    if (result) return { error: result }
    revalidateGroup(groupId, personId)
    return
  }

  // Leader requests share the membership flag (#1193): off = none can be filed. Staff direct adds are unaffected.
  const off = await featureGuard("memberships")
  if (off) return off

  const result = await prisma.$transaction(async (tx) => {
    const gone = await lockGroupAndPerson(tx, groupId, personId)
    if (gone) return gone
    if (await tx.groupMember.findUnique({ where: { groupId_personId: { groupId, personId } }, select: { id: true } })) return ALREADY_MEMBER
    const { count } = await tx.groupMemberRequest.createMany({
      data: [{ groupId, personId, requestedById: g.actor }], skipDuplicates: true,
    })
    if (count === 0) return ALREADY_REQUESTED
    await logAuditTx(tx, g.actor, "GROUP_MEMBER_REQUESTED", ENTITY, groupId, { personId })
    return null
  })
  if (result === ALREADY_MEMBER) return { success: "Already a member of this group." }
  if (result === ALREADY_REQUESTED) return { success: "Already requested. Staff will review it." }
  if (result) return { error: result }
  revalidateGroup(groupId)
  return { success: "Request sent. Staff will review it before the person is added." }
}

/**
 * Decide a pending request inside one tx: the request must still exist (else already decided).
 * Lock order is group, person, then the request row on every path (direct add and request
 * creation lock group and person before touching requests), so approval cannot deadlock
 * with them. Reject only touches the request row, so it takes no other lock.
 */
async function decideRequest(actor: number, requestId: number, approve: boolean): Promise<ActionResult> {
  const out = await prisma.$transaction(async (tx) => {
    const req = await tx.groupMemberRequest.findUnique({ where: { id: requestId }, select: { groupId: true, personId: true } })
    if (!req) return { err: REQUEST_GONE, req: null, groupId: null }
    if (approve) {
      const gone = await lockGroupAndPerson(tx, req.groupId, req.personId)
      // Cleanup of the stuck request commits with this error, so the caller must still revalidate.
      if (gone) return { err: gone, req: null, groupId: req.groupId }
    }
    // Claim: only the decision that deletes the row may act, so a concurrent approve/reject loses.
    const { count: claimed } = await tx.groupMemberRequest.deleteMany({ where: { id: requestId } })
    if (claimed === 0) return { err: REQUEST_GONE, req: null, groupId: null }
    if (approve) await insertLockedMember(tx, actor, req.groupId, req.personId)
    await logAuditTx(tx, actor, approve ? "GROUP_MEMBER_REQUEST_APPROVED" : "GROUP_MEMBER_REQUEST_REJECTED", ENTITY, req.groupId, { personId: req.personId })
    return { err: null, req, groupId: req.groupId }
  })
  if (out.err && out.groupId !== null) revalidateGroup(out.groupId)
  if (out.err || !out.req) return { error: out.err ?? REQUEST_GONE }
  revalidateGroup(out.req.groupId, out.req.personId)
}

/**
 * Approve a leader's add request: the person becomes a MEMBER. canManageGroups-gated.
 * Refused while the memberships feature is off (#1193); Reject stays open so staff can clear the queue.
 */
export async function approveGroupMemberRequest(requestId: number): Promise<ActionResult> {
  return guardedAction({ guard: canManageGroups, blockInDemo: true, args: z.tuple([pgIdArg]) }, [requestId],
    async ({ session }, [id]) => (await featureGuard("memberships")) ?? decideRequest(actorId(session), id, true))
}

/** Reject a leader's add request. canManageGroups-gated. */
export async function rejectGroupMemberRequest(requestId: number): Promise<ActionResult> {
  return guardedAction({ guard: canManageGroups, blockInDemo: true, args: z.tuple([pgIdArg]) }, [requestId],
    async ({ session }, [id]) => decideRequest(actorId(session), id, false))
}

/** Change a member's role (LEADER | MEMBER) and free-text title. */
export async function updateGroupMember(groupId: number, personId: number, role: string, title: string): Promise<ActionResult> {
  const g = await memberEditor(groupId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  const parsed = MemberFieldsSchema.safeParse({ role, title: title ?? "" })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }

  const result = await prisma.$transaction(async (tx) => {
    if (!(await lockLiveGroup(tx, groupId))) return GROUP_GONE
    const { count } = await tx.groupMember.updateMany({ where: { groupId, personId }, data: parsed.data })
    if (count === 0) return "Not a member of this group"
    await logAuditTx(tx, g.actor, "GROUP_MEMBER_UPDATED", ENTITY, groupId, { personId, role: parsed.data.role })
    return null
  })
  if (result) return { error: result }
  revalidateGroup(groupId, personId)
}

/** Remove a person from a group (not a member = success, no audit). */
export async function removeGroupMember(groupId: number, personId: number): Promise<ActionResult> {
  const g = await memberEditor(groupId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }

  const result = await prisma.$transaction(async (tx) => {
    if (!(await lockLiveGroup(tx, groupId))) return GROUP_GONE
    const { count } = await tx.groupMember.deleteMany({ where: { groupId, personId } })
    if (count > 0) await logAuditTx(tx, g.actor, "GROUP_MEMBER_REMOVED", ENTITY, groupId, { personId })
    return null
  })
  if (result) return { error: result }
  revalidateGroup(groupId, personId)
}

/**
 * Let a live EVENT_ORGANISER login manage this group's membership from
 * /my-groups. canManageGroups-gated. Already linked = success.
 */
export async function addGroupLeaderAccess(groupId: number, userId: number): Promise<ActionResult> {
  const g = await manager()
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(groupId) || !isValidPgId(userId)) return { error: "Invalid input" }
  // findFirst so an archived (soft-deleted) user can't be linked by id.
  const user = await prisma.user.findFirst({ where: { id: userId, archivedAt: null }, select: { role: true } })
  if (!user) return { error: "User not found" }
  if (user.role !== UserRole.EVENT_ORGANISER) return { error: "User is not an event organiser" }

  const result = await prisma.$transaction(async (tx) => {
    if (!(await lockLiveGroup(tx, groupId))) return GROUP_GONE
    const { count } = await tx.groupLeaderAccess.createMany({ data: [{ groupId, userId }], skipDuplicates: true })
    if (count > 0) await logAuditTx(tx, g.actor, "GROUP_LEADER_ACCESS_ADDED", ENTITY, groupId, { targetUserId: userId })
    return null
  })
  if (result) return { error: result }
  revalidateGroup(groupId)
}

/** Remove a leader login's access to a group (missing link = success). canManageGroups-gated. */
export async function removeGroupLeaderAccess(groupId: number, userId: number): Promise<ActionResult> {
  const g = await manager()
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(groupId) || !isValidPgId(userId)) return { error: "Invalid input" }
  // Allowed on an archived group too, so access can always be withdrawn.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.groupLeaderAccess.deleteMany({ where: { groupId, userId } })
    if (count > 0) await logAuditTx(tx, g.actor, "GROUP_LEADER_ACCESS_REMOVED", ENTITY, groupId, { targetUserId: userId })
  })
  revalidateGroup(groupId)
}
