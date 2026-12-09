/** @jest-environment node */
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    groupMember: { findUnique: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
    groupAddRequest: { create: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    groupLeaderAccess: { findUnique: jest.fn() },
    person: { findMany: jest.fn() },
    group: { findFirst: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  }
  // Distinct tx client so tests can tell in-transaction writes from global-prisma writes.
  const tx = { __tx: true, groupMember: m.groupMember, groupAddRequest: m.groupAddRequest, $queryRaw: m.$queryRaw }
  m.$transaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx))
  return { prisma: m, __tx: tx }
})
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import * as prismaMod from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { removeGroupMember, searchGroupCandidates } from "@/lib/actions/group"
import { approveGroupAddRequest, rejectGroupAddRequest, requestGroupMember } from "@/lib/actions/groupAddRequest"

const as = (role: UserRole | undefined) => (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "9", role } } : null)
const p = prisma as unknown as {
  groupMember: { findUnique: jest.Mock; createMany: jest.Mock; deleteMany: jest.Mock }
  groupAddRequest: { create: jest.Mock; findFirst: jest.Mock; updateMany: jest.Mock }
  groupLeaderAccess: { findUnique: jest.Mock }
  person: { findMany: jest.Mock }
  group: { findFirst: jest.Mock }
  $transaction: jest.Mock
  $queryRaw: jest.Mock
}
const audit = logAuditTx as jest.Mock
const tx = (prismaMod as unknown as { __tx: object }).__tx

/** Leader of group A (id 4) only. */
const leaderOfA = () =>
  p.groupLeaderAccess.findUnique.mockImplementation(({ where }: { where: { groupId_userId: { groupId: number } } }) =>
    Promise.resolve(where.groupId_userId.groupId === 4 ? { id: 1 } : null))

beforeEach(() => {
  jest.clearAllMocks()
  p.$queryRaw.mockResolvedValue([{ id: 1 }])
  p.groupMember.findUnique.mockResolvedValue(null)
  p.groupMember.createMany.mockResolvedValue({ count: 1 })
  p.groupMember.deleteMany.mockResolvedValue({ count: 1 })
  p.groupAddRequest.create.mockResolvedValue({ id: 70 })
  p.groupAddRequest.findFirst.mockResolvedValue({ groupId: 4, personId: 3 })
  p.groupAddRequest.updateMany.mockResolvedValue({ count: 1 })
  p.person.findMany.mockResolvedValue([])
  leaderOfA()
})

describe("requestGroupMember", () => {
  it("leader of A files a request and it is audited", async () => {
    as(UserRole.EVENT_ORGANISER)
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ success: "Request sent for approval" })
    expect(p.groupAddRequest.create).toHaveBeenCalledWith({ data: { groupId: 4, personId: 3, requestedById: 9 }, select: { id: true } })
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_ADD_REQUESTED", "Group", 4, { requestId: 70, personId: 3 })
    expect(p.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit.mock.calls[0][0]).toBe(tx)
    expect(audit.mock.calls[0][0]).not.toBe(prisma)
  })

  it("leader of A cannot request on group B", async () => {
    as(UserRole.EVENT_ORGANISER)
    await expect(requestGroupMember(5, 3)).resolves.toEqual({ error: "Unauthorized" })
    expect(p.groupAddRequest.create).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it.each([UserRole.VIEWER, UserRole.AUDITOR, undefined])("denies %s", async (role) => {
    as(role)
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ error: "Unauthorized" })
    expect(p.groupAddRequest.create).not.toHaveBeenCalled()
  })

  it("tells staff to add directly", async () => {
    as(UserRole.ADMIN)
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ error: "Staff can add members directly" })
  })

  it("rejects malformed input (zod) before any lookup", async () => {
    as(UserRole.EVENT_ORGANISER)
    for (const [g, pe] of [[0, 3], [4, -1], [1.5, 3], [4, Number.NaN]] as const) {
      await expect(requestGroupMember(g, pe)).resolves.toEqual({ error: "Invalid ID" })
    }
    expect(p.groupLeaderAccess.findUnique).not.toHaveBeenCalled()
  })

  it("existing member: success, no request row, no audit", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupMember.findUnique.mockResolvedValue({ id: 1 })
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ success: "Request sent for approval" })
    expect(p.groupAddRequest.create).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("own duplicate pending request (P2002) is a success", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupAddRequest.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }))
    p.groupAddRequest.findFirst.mockResolvedValue({ requestedById: 9 })
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ success: "Request sent for approval" })
  })

  it("another leader's pending request (P2002) gets a distinct message", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupAddRequest.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }))
    p.groupAddRequest.findFirst.mockResolvedValue({ requestedById: 12 })
    await expect(requestGroupMember(4, 3)).resolves.toEqual({
      success: "Another leader has already requested this person. Staff will review it.",
    })
  })

  it("archived group or person is refused", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.$queryRaw.mockResolvedValueOnce([])
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ error: "Group not found" })
    p.$queryRaw.mockResolvedValueOnce([{ id: 4 }]).mockResolvedValueOnce([])
    await expect(requestGroupMember(4, 3)).resolves.toEqual({ error: "Person not found" })
  })
})

describe("approve / reject", () => {
  it("approve creates the membership, marks APPROVED and audits", async () => {
    as(UserRole.OFFICE_ADMIN)
    await expect(approveGroupAddRequest(70)).resolves.toEqual({ success: "Approved" })
    expect(p.groupAddRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 70, status: "PENDING" },
      data: expect.objectContaining({ status: "APPROVED", decidedById: 9 }),
    })
    expect(p.groupMember.createMany).toHaveBeenCalledWith({ data: [{ groupId: 4, personId: 3 }], skipDuplicates: true })
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_ADD_APPROVED", "Group", 4, { requestId: 70, personId: 3 })
  })

  it("reject does NOT create a membership, marks REJECTED and audits", async () => {
    as(UserRole.ADMIN)
    await expect(rejectGroupAddRequest(70)).resolves.toEqual({ success: "Rejected" })
    expect(p.groupMember.createMany).not.toHaveBeenCalled()
    expect(p.groupAddRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 70, status: "PENDING" },
      data: expect.objectContaining({ status: "REJECTED", decidedById: 9 }),
    })
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_ADD_REJECTED", "Group", 4, { requestId: 70, personId: 3 })
  })

  it("a leader cannot approve or reject their own request", async () => {
    as(UserRole.EVENT_ORGANISER)
    await expect(approveGroupAddRequest(70)).resolves.toEqual({ error: "Unauthorized" })
    await expect(rejectGroupAddRequest(70)).resolves.toEqual({ error: "Unauthorized" })
    expect(p.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("already decided: no membership, no audit", async () => {
    as(UserRole.ADMIN)
    p.groupAddRequest.findFirst.mockResolvedValue(null)
    await expect(approveGroupAddRequest(70)).resolves.toEqual({ error: "Request not found or already decided" })
    p.groupAddRequest.findFirst.mockResolvedValue({ groupId: 4, personId: 3 })
    p.groupAddRequest.updateMany.mockResolvedValue({ count: 0 })
    await expect(approveGroupAddRequest(70)).resolves.toEqual({ error: "Request not found or already decided" })
    expect(p.groupMember.createMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("rejects malformed ids", async () => {
    as(UserRole.ADMIN)
    await expect(approveGroupAddRequest(-2)).resolves.toEqual({ error: "Invalid ID" })
    await expect(rejectGroupAddRequest(Number.NaN)).resolves.toEqual({ error: "Invalid ID" })
  })
})

describe("leader remove and search", () => {
  it("leader of A removes directly, audited; cannot remove on B", async () => {
    as(UserRole.EVENT_ORGANISER)
    await expect(removeGroupMember(4, 3)).resolves.toBeUndefined()
    expect(p.groupMember.deleteMany).toHaveBeenCalledWith({ where: { groupId: 4, personId: 3 } })
    expect(audit).toHaveBeenCalledWith(tx, 9, "GROUP_MEMBER_REMOVED", "Group", 4, { personId: 3 })
    p.groupMember.deleteMany.mockClear()
    audit.mockClear()
    await expect(removeGroupMember(5, 3)).resolves.toEqual({ error: "Unauthorized" })
    expect(p.groupMember.deleteMany).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("search selects only name + family name, active people, never contact fields; B is denied", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.group.findFirst.mockResolvedValue({ id: 4 })
    p.person.findMany.mockResolvedValue([{ id: 3, firstName: "Ann", lastName: "Lee", family: { name: "Lee" } }])
    await expect(searchGroupCandidates(4, "ann")).resolves.toEqual({ people: [{ id: 3, name: "Ann Lee", familyName: "Lee" }] })
    const arg = p.person.findMany.mock.calls[0][0]
    expect(arg.where.archivedAt).toBeNull()
    expect(arg.select).toEqual({ id: true, firstName: true, lastName: true, family: { select: { name: true } } })
    expect(JSON.stringify(arg.select)).not.toMatch(/email|mobile|phone|address|dob|birth|children/i)
    p.person.findMany.mockClear()
    await expect(searchGroupCandidates(5, "ann")).resolves.toEqual({ error: "Unauthorized" })
    expect(p.person.findMany).not.toHaveBeenCalled()
  })
})
