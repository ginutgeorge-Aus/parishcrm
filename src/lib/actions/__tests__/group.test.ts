/** @jest-environment node */
import { UserRole } from "@/lib/generated/prisma/enums"
import { rateLimit } from "@/lib/rateLimit"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  // Each client gets its OWN jest.fn delegates, so a write that runs outside the
  // transaction callback lands on `prisma`, not `tx`, and the tests can tell.
  const client = () => ({
    group: { create: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn() },
    groupMember: { createMany: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn(), findUnique: jest.fn() },
    groupLeaderAccess: { findUnique: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
    groupMemberRequest: { findUnique: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
    person: { findMany: jest.fn() },
    user: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
  })
  const m = { ...client(), $transaction: jest.fn() }
  const tx = client()
  m.$transaction.mockImplementation((fn: (tx: ReturnType<typeof client>) => unknown) => fn(tx))
  return { prisma: m, tx }
})
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
jest.mock("@/lib/featureFlags", () => ({ featureGuard: jest.fn().mockResolvedValue(null) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn((url: string) => { throw new Error(`REDIRECT:${url}`) }) }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { assertNotDemo } from "@/lib/demoMode"
import { featureGuard } from "@/lib/featureFlags"
import {
  addGroupLeaderAccess, addGroupMember, approveGroupMemberRequest, archiveGroup, rejectGroupMemberRequest, createGroup, removeGroupLeaderAccess,
  removeGroupMember, restoreGroup, searchGroupCandidates, updateGroup, updateGroupMember,
} from "@/lib/actions/group"

const as = (role: UserRole | undefined) => (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "9", role } } : null)
const p = prisma as unknown as {
  group: { create: jest.Mock; updateMany: jest.Mock; findFirst: jest.Mock }
  groupMember: { createMany: jest.Mock; updateMany: jest.Mock; deleteMany: jest.Mock; findUnique: jest.Mock }
  groupMemberRequest: { findUnique: jest.Mock; createMany: jest.Mock; deleteMany: jest.Mock }
  groupLeaderAccess: { findUnique: jest.Mock; createMany: jest.Mock; deleteMany: jest.Mock }
  person: { findMany: jest.Mock }
  user: { findFirst: jest.Mock }
  $transaction: jest.Mock
  $queryRaw: jest.Mock
}
const audit = logAuditTx as jest.Mock
// The transaction client: every write the actions make inside $transaction lands here.
const t = (jest.requireMock("@/lib/prisma") as { tx: typeof p }).tx
const tx = t

/** Row-lock queries: Group row live/archived, Person row live/archived. */
const locks = (groupLive = true, personLive = true) =>
  t.$queryRaw.mockImplementation((sql: TemplateStringsArray) => {
    const q = sql.join("?")
    if (q.includes('FROM "Group"')) return Promise.resolve(groupLive ? [{ id: 4 }] : [])
    if (q.includes('FROM "Person"')) return Promise.resolve(personLive ? [{ id: 3 }] : [])
    return Promise.resolve([])
  })

/** FormData from a plain object. */
const form = (o: Record<string, string>) => {
  const f = new FormData()
  for (const [k, v] of Object.entries(o)) f.set(k, v)
  return f
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(featureGuard as jest.Mock).mockResolvedValue(null)
  as(UserRole.ADMIN)
  locks()
  t.group.create.mockResolvedValue({ id: 4 })
  t.group.updateMany.mockResolvedValue({ count: 1 })
  p.group.findFirst.mockResolvedValue({ id: 4 })
  t.groupMember.createMany.mockResolvedValue({ count: 1 })
  t.groupMember.updateMany.mockResolvedValue({ count: 1 })
  t.groupMember.deleteMany.mockResolvedValue({ count: 1 })
  t.groupMemberRequest.createMany.mockResolvedValue({ count: 1 })
  t.groupMemberRequest.deleteMany.mockResolvedValue({ count: 1 })
  t.groupMember.findUnique.mockResolvedValue(null)
  t.groupLeaderAccess.createMany.mockResolvedValue({ count: 1 })
  t.groupLeaderAccess.deleteMany.mockResolvedValue({ count: 1 })
  p.groupLeaderAccess.findUnique.mockResolvedValue(null)
  p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
  p.person.findMany.mockResolvedValue([])
})

/** Every write and row lock belongs in the transaction: the outer client must see none. */
afterEach(() => {
  for (const m of [
    p.group.create, p.group.updateMany, p.groupMember.createMany, p.groupMember.updateMany, p.groupMember.deleteMany,
    p.groupMemberRequest.createMany, p.groupMemberRequest.deleteMany, p.groupLeaderAccess.createMany, p.groupLeaderAccess.deleteMany,
    p.$queryRaw,
  ]) expect(m).not.toHaveBeenCalled()
})

/** The tx passed to logAuditTx must be the transaction client, i.e. audit ran inside the tx. */
function expectAuditInTx(action: string, metadata?: Record<string, unknown>) {
  expect(p.$transaction).toHaveBeenCalled()
  expect(tx).not.toBe(prisma)
  expect(audit).toHaveBeenCalledWith(tx, 9, action, "Group", 4, ...(metadata ? [metadata] : []))
}

describe("group manager actions", () => {
  const managerCalls = {
    createGroup: () => createGroup(undefined, form({ name: "Choir", category: "MINISTRY" })),
    updateGroup: () => updateGroup(4, undefined, form({ name: "Choir", category: "MINISTRY" })),
    archiveGroup: () => archiveGroup(4),
    restoreGroup: () => restoreGroup(4),
    addGroupLeaderAccess: () => addGroupLeaderAccess(4, 7),
    removeGroupLeaderAccess: () => removeGroupLeaderAccess(4, 7),
  }

  it.each([UserRole.VIEWER, UserRole.AUDITOR, UserRole.EVENT_ORGANISER, undefined])("deny %s on every manager action", async (role) => {
    as(role)
    // A linked organiser is still not a manager.
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    for (const call of Object.values(managerCalls)) {
      await expect(call()).resolves.toEqual({ error: "Unauthorized" })
    }
    expect(p.$transaction).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("blocks writes in demo mode", async () => {
    ;(assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Demo" })
    await expect(archiveGroup(4)).resolves.toEqual({ error: "Demo" })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it.each([UserRole.ADMIN, UserRole.PASTOR, UserRole.OFFICE_ADMIN])("%s creates a group with an audit row in the tx, then redirects", async (role) => {
    as(role)
    await expect(createGroup(undefined, form({ name: " Choir ", category: "MINISTRY", description: "Sings" }))).rejects.toThrow("REDIRECT:/groups/4")
    expect(t.group.create).toHaveBeenCalledWith({ data: { name: "Choir", category: "MINISTRY", description: "Sings" }, select: { id: true } })
    expectAuditInTx("GROUP_CREATED", { category: "MINISTRY" })
  })

  it("rejects an invalid form and a duplicate name", async () => {
    await expect(createGroup(undefined, form({ name: "", category: "MINISTRY" }))).resolves.toEqual({ error: "Name is required" })
    t.group.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }))
    await expect(createGroup(undefined, form({ name: "Choir", category: "MINISTRY" }))).resolves.toEqual({
      error: "A group with this name already exists (it may be archived)",
    })
  })

  it("updates only a live group", async () => {
    await expect(updateGroup(4, undefined, form({ name: "Choir", category: "COMMITTEE" }))).rejects.toThrow("REDIRECT:/groups/4")
    expect(t.group.updateMany).toHaveBeenCalledWith({ where: { id: 4, archivedAt: null }, data: { name: "Choir", category: "COMMITTEE", description: "" } })
    expectAuditInTx("GROUP_UPDATED", { category: "COMMITTEE" })
    audit.mockClear()
    t.group.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(updateGroup(4, undefined, form({ name: "Choir", category: "COMMITTEE" }))).resolves.toEqual({ error: "Group not found" })
    expect(audit).not.toHaveBeenCalled()
  })

  it("archives and restores, auditing only a real change", async () => {
    await expect(archiveGroup(4)).resolves.toBeUndefined()
    expect(t.group.updateMany).toHaveBeenCalledWith({ where: { id: 4, archivedAt: null }, data: { archivedAt: expect.any(Date) } })
    expectAuditInTx("GROUP_ARCHIVED")
    await expect(restoreGroup(4)).resolves.toBeUndefined()
    expect(t.group.updateMany).toHaveBeenLastCalledWith({ where: { id: 4, archivedAt: { not: null } }, data: { archivedAt: null } })
    expectAuditInTx("GROUP_RESTORED")
    audit.mockClear()
    t.group.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(archiveGroup(4)).resolves.toEqual({ error: "Group not found" })
    expect(audit).not.toHaveBeenCalled()
    await expect(archiveGroup(0)).resolves.toEqual({ error: "Invalid group" })
  })

  it("links only a live Event organiser login to a live group", async () => {
    await expect(addGroupLeaderAccess(4, 7)).resolves.toBeUndefined()
    expect(t.groupLeaderAccess.createMany).toHaveBeenCalledWith({ data: [{ groupId: 4, userId: 7 }], skipDuplicates: true })
    expectAuditInTx("GROUP_LEADER_ACCESS_ADDED", { targetUserId: 7 })

    p.user.findFirst.mockResolvedValueOnce({ role: UserRole.VIEWER })
    await expect(addGroupLeaderAccess(4, 7)).resolves.toEqual({ error: "User is not an event organiser" })
    p.user.findFirst.mockResolvedValueOnce(null)
    await expect(addGroupLeaderAccess(4, 7)).resolves.toEqual({ error: "User not found" })
    locks(false)
    await expect(addGroupLeaderAccess(4, 7)).resolves.toEqual({ error: "Group not found" })
  })

  it("unlinks a leader login with an audit row in the tx", async () => {
    await expect(removeGroupLeaderAccess(4, 7)).resolves.toBeUndefined()
    expect(t.groupLeaderAccess.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, userId: 7 } })
    expectAuditInTx("GROUP_LEADER_ACCESS_REMOVED", { targetUserId: 7 })
  })
})

describe("member request decisions", () => {
  // Return the fixture only for the expected selector, so a lookup by a wrong id finds nothing.
  beforeEach(() => t.groupMemberRequest.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === 5 ? { groupId: 4, personId: 3 } : null))

  it.each([UserRole.VIEWER, UserRole.AUDITOR, UserRole.EVENT_ORGANISER, undefined])("deny %s", async (role) => {
    as(role)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Unauthorized" })
    await expect(rejectGroupMemberRequest(5)).resolves.toEqual({ error: "Unauthorized" })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it.each([UserRole.ADMIN, UserRole.PASTOR, UserRole.OFFICE_ADMIN])("%s may approve and reject", async (role) => {
    as(role)
    await expect(approveGroupMemberRequest(5)).resolves.toBeUndefined()
    await expect(rejectGroupMemberRequest(5)).resolves.toBeUndefined()
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_MEMBER_REQUEST_APPROVED", "Group", 4, { personId: 3 })
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_MEMBER_REQUEST_REJECTED", "Group", 4, { personId: 3 })
  })

  it("approve is refused while the memberships feature is off; reject still clears the queue", async () => {
    ;(featureGuard as jest.Mock).mockResolvedValue({ error: "This feature is turned off." })
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "This feature is turned off." })
    expect(featureGuard).toHaveBeenCalledWith("memberships")
    expect(p.$transaction).not.toHaveBeenCalled()
    await expect(rejectGroupMemberRequest(5)).resolves.toBeUndefined()
    expectAuditInTx("GROUP_MEMBER_REQUEST_REJECTED", { personId: 3 })
  })

  it("approve adds the member, clears the request, audits both", async () => {
    await expect(approveGroupMemberRequest(5)).resolves.toBeUndefined()
    expect(t.groupMemberRequest.findUnique).toHaveBeenCalledWith({ where: { id: 5 }, select: { groupId: true, personId: true } })
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { id: 5 } })
    expect(t.groupMember.createMany).toHaveBeenCalledWith({ data: [{ groupId: 4, personId: 3 }], skipDuplicates: true })
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
    expectAuditInTx("GROUP_MEMBER_ADDED", { personId: 3 })
    expectAuditInTx("GROUP_MEMBER_REQUEST_APPROVED", { personId: 3 })
  })

  it("approve locks group and person BEFORE claiming the request (same order as direct add, no deadlock)", async () => {
    await approveGroupMemberRequest(5)
    const claim = t.groupMemberRequest.deleteMany.mock.calls.findIndex(([a]) => a.where.id === 5)
    const claimAt = t.groupMemberRequest.deleteMany.mock.invocationCallOrder[claim]
    expect(t.$queryRaw).toHaveBeenCalledTimes(2)
    for (const lockAt of t.$queryRaw.mock.invocationCallOrder) expect(lockAt).toBeLessThan(claimAt)
  })

  it("reject takes no group or person lock", async () => {
    await rejectGroupMemberRequest(5)
    expect(t.$queryRaw).not.toHaveBeenCalled()
  })

  it("reject deletes the request and adds nobody", async () => {
    await expect(rejectGroupMemberRequest(5)).resolves.toBeUndefined()
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { id: 5 } })
    expect(t.groupMember.createMany).not.toHaveBeenCalled()
    expectAuditInTx("GROUP_MEMBER_REQUEST_REJECTED", { personId: 3 })
  })

  it("an already-decided request and an archived group are refused", async () => {
    t.groupMemberRequest.findUnique.mockResolvedValueOnce(null)
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Request not found or already decided" })
    locks(false)
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Group not found" })
    expect(audit).not.toHaveBeenCalled()
  })

  it("reject of a request someone else just decided: refused, no audit", async () => {
    t.groupMemberRequest.deleteMany.mockResolvedValueOnce({ count: 0 })
    await expect(rejectGroupMemberRequest(5)).resolves.toEqual({ error: "Request not found or already decided" })
    expect(audit).not.toHaveBeenCalled()
  })

  it("approve of a request someone else just rejected: refused, member not added, no audit", async () => {
    t.groupMemberRequest.deleteMany.mockResolvedValueOnce({ count: 0 })
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Request not found or already decided" })
    expect(t.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("approve for an archived person or group deletes the stuck request and audits nothing", async () => {
    locks(true, false)
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Person not found" })
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
    t.groupMemberRequest.deleteMany.mockClear()
    locks(false)
    await expect(approveGroupMemberRequest(5)).resolves.toEqual({ error: "Group not found" })
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
    expect(t.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("rejects a bad id", async () => {
    await expect(approveGroupMemberRequest(-1)).resolves.toEqual({ error: "Invalid ID" })
  })
})

describe("membership actions", () => {
  const memberCalls = {
    addGroupMember: () => addGroupMember(4, 3),
    updateGroupMember: () => updateGroupMember(4, 3, "LEADER", "Secretary"),
    removeGroupMember: () => removeGroupMember(4, 3),
    searchGroupCandidates: () => searchGroupCandidates(4, "Jo"),
  }

  it.each([UserRole.VIEWER, UserRole.AUDITOR, undefined])("deny %s", async (role) => {
    as(role)
    for (const call of Object.values(memberCalls)) {
      await expect(call()).resolves.toEqual({ error: "Unauthorized" })
    }
    expect(p.$transaction).not.toHaveBeenCalled()
    expect(p.person.findMany).not.toHaveBeenCalled()
  })

  it("denies an organiser on a group they are not linked to", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue(null)
    for (const call of Object.values(memberCalls)) {
      await expect(call()).resolves.toEqual({ error: "Unauthorized" })
    }
    expect(p.groupLeaderAccess.findUnique).toHaveBeenCalledWith({ where: { groupId_userId: { groupId: 4, userId: 9 } }, select: { id: true } })
    expect(p.$transaction).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("lets a linked organiser update and remove members, but only REQUEST an add", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    await expect(addGroupMember(4, 3)).resolves.toEqual({ success: expect.stringContaining("Request sent") })
    expect(t.groupMember.createMany).not.toHaveBeenCalled()
    expect(t.groupMemberRequest.createMany).toHaveBeenCalledWith({ data: [{ groupId: 4, personId: 3, requestedById: 9 }], skipDuplicates: true })
    expectAuditInTx("GROUP_MEMBER_REQUESTED", { personId: 3 })
    await expect(updateGroupMember(4, 3, "LEADER", " Secretary ")).resolves.toBeUndefined()
    expect(t.groupMember.updateMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 }, data: { role: "LEADER", title: "Secretary" } })
    expectAuditInTx("GROUP_MEMBER_UPDATED", { personId: 3, role: "LEADER" })
    await expect(removeGroupMember(4, 3)).resolves.toBeUndefined()
    expect(t.groupMember.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
    expectAuditInTx("GROUP_MEMBER_REMOVED", { personId: 3 })
  })

  it("adds idempotently: an existing member writes no audit row", async () => {
    t.groupMember.createMany.mockResolvedValueOnce({ count: 0 })
    await expect(addGroupMember(4, 3)).resolves.toBeUndefined()
    expect(t.groupMember.createMany).toHaveBeenCalledWith({ data: [{ groupId: 4, personId: 3 }], skipDuplicates: true })
    expect(audit).not.toHaveBeenCalled()
  })

  it("organiser add: a duplicate request or an existing member writes nothing and no audit", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    t.groupMemberRequest.createMany.mockResolvedValueOnce({ count: 0 })
    await expect(addGroupMember(4, 3)).resolves.toEqual({ success: expect.stringContaining("Already requested") })
    expect(audit).not.toHaveBeenCalled()
    t.groupMember.findUnique.mockImplementation(async ({ where }: { where: { groupId_personId: { groupId: number; personId: number } } }) =>
      where.groupId_personId.groupId === 4 && where.groupId_personId.personId === 3 ? { id: 1 } : null)
    await expect(addGroupMember(4, 3)).resolves.toEqual({ success: expect.stringContaining("Already a member") })
    expect(t.groupMember.findUnique).toHaveBeenCalledWith({ where: { groupId_personId: { groupId: 4, personId: 3 } }, select: { id: true } })
    expect(t.groupMemberRequest.createMany).toHaveBeenCalledTimes(1)
  })

  it("organiser add is refused while the memberships feature is off; staff direct add is not", async () => {
    ;(featureGuard as jest.Mock).mockResolvedValue({ error: "This feature is turned off." })
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    await expect(addGroupMember(4, 3)).resolves.toEqual({ error: "This feature is turned off." })
    expect(featureGuard).toHaveBeenCalledWith("memberships")
    expect(p.$transaction).not.toHaveBeenCalled()
    as(UserRole.ADMIN)
    await expect(addGroupMember(4, 3)).resolves.toBeUndefined()
    expect(t.groupMember.createMany).toHaveBeenCalled()
  })

  it("organiser add refuses an archived group or person", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    locks(false)
    await expect(addGroupMember(4, 3)).resolves.toEqual({ error: "Group not found" })
    locks(true, false)
    await expect(addGroupMember(4, 3)).resolves.toEqual({ error: "Person not found" })
    expect(t.groupMemberRequest.createMany).not.toHaveBeenCalled()
  })

  it("manager add also clears any pending request for the pair", async () => {
    await expect(addGroupMember(4, 3)).resolves.toBeUndefined()
    expect(t.groupMemberRequest.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
  })

  it("organiser search needs 3+ chars, hides family name, skips people with a pending request", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    await expect(searchGroupCandidates(4, "jo")).resolves.toEqual({ people: [] })
    expect(p.person.findMany).not.toHaveBeenCalled()
    p.person.findMany.mockResolvedValueOnce([{ id: 3, firstName: "Joe", lastName: "Doe", family: { name: "Doe" } }])
    await expect(searchGroupCandidates(4, "joe")).resolves.toEqual({ people: [{ id: 3, name: "Joe Doe", familyName: "" }] })
    expect(p.person.findMany.mock.calls[0][0].where.groupMemberRequests).toEqual({ none: { groupId: 4 } })
  })

  it("rate-limits the candidate search per user", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    ;(rateLimit as jest.Mock).mockReturnValueOnce(false)
    await expect(searchGroupCandidates(4, "joe")).resolves.toEqual({ error: expect.stringContaining("Too many") })
    expect(p.person.findMany).not.toHaveBeenCalled()
    expect((rateLimit as jest.Mock).mock.calls[0][0]).toBe("group-search:9") // key carries the user id
  })

  it("does not charge the search limit when the group is archived", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
    p.group.findFirst.mockResolvedValueOnce(null)
    await expect(searchGroupCandidates(4, "joe")).resolves.toEqual({ error: "Group not found" })
    expect(rateLimit).not.toHaveBeenCalled()
  })

  it("refuses an archived group or an archived person, inside the tx", async () => {
    locks(false)
    await expect(addGroupMember(4, 3)).resolves.toEqual({ error: "Group not found" })
    await expect(updateGroupMember(4, 3, "MEMBER", "")).resolves.toEqual({ error: "Group not found" })
    await expect(removeGroupMember(4, 3)).resolves.toEqual({ error: "Group not found" })
    locks(true, false)
    await expect(addGroupMember(4, 3)).resolves.toEqual({ error: "Person not found" })
    expect(t.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("validates ids, role and title", async () => {
    await expect(addGroupMember(4, -1)).resolves.toEqual({ error: "Invalid person" })
    await expect(addGroupMember(0, 3)).resolves.toEqual({ error: "Invalid group" })
    await expect(updateGroupMember(4, 3, "OWNER", "")).resolves.toEqual({ error: "Invalid role" })
    await expect(updateGroupMember(4, 3, "MEMBER", "x".repeat(61))).resolves.toEqual({ error: "Title must be 60 characters or fewer" })
    t.groupMember.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(updateGroupMember(4, 3, "MEMBER", "")).resolves.toEqual({ error: "Not a member of this group" })
    expect(audit).not.toHaveBeenCalled()
  })

  it("searches live non-members by name, names only, short queries skipped", async () => {
    await expect(searchGroupCandidates(4, "J")).resolves.toEqual({ people: [] })
    expect(p.person.findMany).not.toHaveBeenCalled()
    p.person.findMany.mockResolvedValueOnce([{ id: 3, firstName: "Jo", lastName: "Doe", family: { name: "Doe" } }])
    await expect(searchGroupCandidates(4, "jo doe")).resolves.toEqual({ people: [{ id: 3, name: "Jo Doe", familyName: "Doe" }] })
    const arg = p.person.findMany.mock.calls[0][0]
    expect(arg.where.archivedAt).toBeNull()
    expect(arg.where.groupMemberships).toEqual({ none: { groupId: 4 } })
    expect(arg.select).not.toHaveProperty("email")
    expect(arg.take).toBe(20)
  })

  it("refuses to search for an archived group", async () => {
    p.group.findFirst.mockResolvedValueOnce(null)
    await expect(searchGroupCandidates(4, "jo")).resolves.toEqual({ error: "Group not found" })
    expect(p.person.findMany).not.toHaveBeenCalled()
  })
})
