/** @jest-environment node */
jest.mock("@/lib/membershipSettings", () => ({ getMembershipSettings: jest.fn().mockResolvedValue({ minDues: null }) }))
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    family: { findUnique: jest.fn(), delete: jest.fn() },
    person: { findMany: jest.fn(), updateMany: jest.fn() },
    transaction: { count: jest.fn(), updateMany: jest.fn() },
    familyUpdateSubmission: { count: jest.fn() },
    membershipApplication: { updateMany: jest.fn() },
    sundaySchoolRegistration: { updateMany: jest.fn() },
    fundraiserEntry: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
  },
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn(), logAuditManyTx: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/fundraiserFamilyLink", () => ({
  ...jest.requireActual("@/lib/fundraiserFamilyLink"),
  reassignFundraiserEntriesTx: jest.fn().mockResolvedValue({ moved: 0, folded: 0, unlinked: 0, foldedEntryIds: [] }),
}))
jest.mock("@/lib/familySubmissionLock", () => ({ lockMergeSubmissions: jest.fn().mockResolvedValue(0) }))
jest.mock("@/lib/fundraiserCheckout", () => ({ expireOpenFundraiserCheckouts: jest.fn() }))

const mockSsRegUpdateMany = jest.fn()
const mockAuth = auth as jest.Mock
const mockFamilyFindUnique = prisma.family.findUnique as jest.Mock
const mockPersonFindMany = prisma.person.findMany as jest.Mock
const mockTransactionCount = prisma.transaction.count as jest.Mock
const mockPersonUpdateMany = prisma.person.updateMany as jest.Mock
const mockTransactionUpdateMany = prisma.transaction.updateMany as jest.Mock
const mockFamilyDelete = prisma.family.delete as jest.Mock
const mockPrismaTransaction = prisma.$transaction as jest.Mock
const mockSubmissionCount = prisma.familyUpdateSubmission.count as jest.Mock
const mockMembershipUpdateMany = prisma.membershipApplication.updateMany as jest.Mock
// reparent invite + settled submission history to the surviving family.
const mockInviteUpdateMany = jest.fn()
const mockSubmissionUpdateMany = jest.fn()
import { logAudit, logAuditManyTx } from "@/lib/audit"
const mockLogAudit = logAudit as jest.Mock
const mockLogAuditManyTx = logAuditManyTx as jest.Mock

import { previewMerge, mergeFamilies } from "@/lib/actions/family"
import { revalidatePath } from "next/cache"
import { lockMergeSubmissions } from "@/lib/familySubmissionLock"

const adminSession = { user: { role: "ADMIN", id: "1" } }

describe("previewMerge", () => {
  beforeEach(() => { jest.clearAllMocks(); mockAuth.mockResolvedValue(adminSession); mockSubmissionCount.mockResolvedValue(0) })

  it("returns error for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "VIEWER", id: "2" } })
    expect(await previewMerge(1, 2)).toEqual({ error: "Unauthorized" })
  })

  it("returns error for same IDs", async () => {
    expect(await previewMerge(3, 3)).toEqual({ error: "Source and target must be different families." })
  })

  it("returns error when family not found", async () => {
    mockFamilyFindUnique.mockResolvedValue(null)
    expect(await previewMerge(1, 2)).toEqual({ error: "Family not found." })
  })

  it("detects person name conflicts", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "A", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "B", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "John", lastName: "Smith" }])
      .mockResolvedValueOnce([{ firstName: "John", lastName: "Smith" }])
    mockTransactionCount.mockResolvedValue(5)
    const result = await previewMerge(1, 2)
    expect(result).toMatchObject({ conflicts: ["John Smith"], transactionCount: 5 })
  })

  it("returns empty conflicts when no name overlap", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "A", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "B", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(3)
    const result = await previewMerge(1, 2)
    expect(result).toMatchObject({ conflicts: [] })
  })
})

describe("mergeFamilies", () => {
  beforeEach(() => { jest.clearAllMocks(); mockAuth.mockResolvedValue(adminSession); mockSubmissionCount.mockResolvedValue(0) })

  it("returns error for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "VIEWER", id: "2" } })
    expect(await mergeFamilies(1, 2)).toEqual({ error: "Unauthorized" })
  })

  it("returns error for same IDs", async () => {
    expect(await mergeFamilies(3, 3)).toEqual({ error: "Source and target must be different families." })
  })

  it("returns conflicts when names overlap", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "A", memberNo: null })
      .mockResolvedValueOnce({ id: 2, name: "B", memberNo: null })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "John", lastName: "Smith" }])
      .mockResolvedValueOnce([{ firstName: "John", lastName: "Smith" }])
    mockTransactionCount.mockResolvedValue(0)
    expect(await mergeFamilies(1, 2)).toEqual({ conflicts: ["John Smith"] })
  })

  it("lists source details the merge will drop (AUD-5-03)", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "A", memberNo: "C1", address: "1 A St", suburb: "Kept", monthlyDues: "50" })
      .mockResolvedValueOnce({ id: 2, name: "B", memberNo: null, address: "9 B St", suburb: null, monthlyDues: null })
    mockPersonFindMany.mockResolvedValue([])
    mockTransactionCount.mockResolvedValue(0)
    const r = await previewMerge(1, 2)
    expect(r).toMatchObject({ droppedFields: ["Address", "Member number"] }) // suburb + dues fill blanks
  })

  it("blocks the merge when the source family has pending self-update submissions", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: null })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: null })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(0)
    mockSubmissionCount.mockResolvedValue(2)
    const result = await mergeFamilies(1, 2)
    expect(result.conflicts?.[0]).toContain("2 pending self-update submissions")
    expect(mockPrismaTransaction).not.toHaveBeenCalled()
  })

  it("runs $transaction and returns success on clean merge", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(2)
    mockPrismaTransaction.mockImplementation(async (fn: Function) =>
      fn({
        person: { updateMany: mockPersonUpdateMany },
        transaction: { updateMany: mockTransactionUpdateMany },
        membershipApplication: { updateMany: mockMembershipUpdateMany },
        sundaySchoolRegistration: { updateMany: mockSsRegUpdateMany },
        familyUpdateInvite: { updateMany: mockInviteUpdateMany },
        familyUpdateSubmission: { updateMany: mockSubmissionUpdateMany },
        followUpTask: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        fundraiserEntry: { count: jest.fn().mockResolvedValue(0) },
        family: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), findUniqueOrThrow: jest.fn().mockResolvedValue({ name: "Old" }), delete: mockFamilyDelete },
      })
    )
    mockPersonUpdateMany.mockResolvedValue({ count: 1 })
    mockTransactionUpdateMany.mockResolvedValue({ count: 2 })
    mockMembershipUpdateMany.mockResolvedValue({ count: 0 })
    mockFamilyDelete.mockResolvedValue({})
    expect(await mergeFamilies(1, 2)).toEqual({ success: true, fundraiser: { moved: 0, folded: 0, unlinked: 0 } })
    expect(mockPersonUpdateMany).toHaveBeenCalledWith({ where: { familyId: 1 }, data: { familyId: 2 } })
    expect(mockTransactionUpdateMany).toHaveBeenCalledWith({ where: { familyId: 1 }, data: { familyId: 2 } })
    // invite + submission history reparented to the target, not cascade-deleted.
    expect(mockInviteUpdateMany).toHaveBeenCalledWith({ where: { familyId: 1 }, data: { familyId: 2 } })
    expect(mockSubmissionUpdateMany).toHaveBeenCalledWith({ where: { familyId: 1 }, data: { familyId: 2 } })
    // Sunday School registrations are re-pointed at the target, not nulled by the source delete.
    expect(mockSsRegUpdateMany).toHaveBeenCalledWith({ where: { linkedFamilyId: 1 }, data: { linkedFamilyId: 2 } })
    expect(mockFamilyDelete).toHaveBeenCalledWith({ where: { id: 1 } })
  })

  it("re-homes family-level follow-up tasks and audits each as FOLLOW_UP_REHOMED", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(0)
    const taskFindMany = jest.fn().mockResolvedValue([{ id: 31 }, { id: 32 }])
    const taskUpdateMany = jest.fn().mockResolvedValue({ count: 2 })
    const tx = {
      person: { updateMany: mockPersonUpdateMany },
      transaction: { updateMany: mockTransactionUpdateMany },
      membershipApplication: { updateMany: mockMembershipUpdateMany },
        sundaySchoolRegistration: { updateMany: jest.fn() },
      familyUpdateInvite: { updateMany: mockInviteUpdateMany },
      familyUpdateSubmission: { updateMany: mockSubmissionUpdateMany },
      followUpTask: { findMany: taskFindMany, updateMany: taskUpdateMany },
      fundraiserEntry: { count: jest.fn().mockResolvedValue(0) },
      family: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), findUniqueOrThrow: jest.fn().mockResolvedValue({ name: "Old" }), delete: mockFamilyDelete },
    }
    mockPrismaTransaction.mockImplementation(async (fn: Function) => fn(tx))
    mockPersonUpdateMany.mockResolvedValue({ count: 1 })
    mockTransactionUpdateMany.mockResolvedValue({ count: 0 })
    mockMembershipUpdateMany.mockResolvedValue({ count: 0 })
    mockFamilyDelete.mockResolvedValue({})
    expect(await mergeFamilies(1, 2)).toEqual({ success: true, fundraiser: { moved: 0, folded: 0, unlinked: 0 } })
    expect(taskUpdateMany).toHaveBeenCalledWith({ where: { familyId: 1 }, data: { familyId: 2 } })
    expect(mockLogAuditManyTx).toHaveBeenCalledWith(tx, [
      { userId: 1, action: "FOLLOW_UP_REHOMED", resourceType: "FollowUpTask", resourceId: 31, metadata: { fromFamilyId: 1, toFamilyId: 2, merge: true } },
      { userId: 1, action: "FOLLOW_UP_REHOMED", resourceType: "FollowUpTask", resourceId: 32, metadata: { fromFamilyId: 1, toFamilyId: 2, merge: true } },
    ])
  })

  it("relinks membership applications from source to target before deleting", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(0)
    mockPrismaTransaction.mockImplementation(async (fn: Function) =>
      fn({
        person: { updateMany: mockPersonUpdateMany },
        transaction: { updateMany: mockTransactionUpdateMany },
        membershipApplication: { updateMany: mockMembershipUpdateMany },
        sundaySchoolRegistration: { updateMany: jest.fn() },
        familyUpdateInvite: { updateMany: mockInviteUpdateMany },
        familyUpdateSubmission: { updateMany: mockSubmissionUpdateMany },
        followUpTask: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        fundraiserEntry: { count: jest.fn().mockResolvedValue(0) },
        family: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), findUniqueOrThrow: jest.fn().mockResolvedValue({ name: "Old" }), delete: mockFamilyDelete },
      })
    )
    mockPersonUpdateMany.mockResolvedValue({ count: 1 })
    mockTransactionUpdateMany.mockResolvedValue({ count: 0 })
    mockMembershipUpdateMany.mockResolvedValue({ count: 2 })
    mockFamilyDelete.mockResolvedValue({})
    expect(await mergeFamilies(1, 2)).toEqual({ success: true, fundraiser: { moved: 0, folded: 0, unlinked: 0 } })
    expect(mockMembershipUpdateMany).toHaveBeenCalledWith({
      where: { linkedFamilyId: 1 },
      data: { linkedFamilyId: 2 },
    })
  })

  // a tab open on the target or source family detail page otherwise
  // keeps showing stale pre-merge members/giving.
  it("revalidates both the target and source family detail pages", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: "C2" })
    mockPersonFindMany
      .mockResolvedValueOnce([{ firstName: "Alice", lastName: "X" }])
      .mockResolvedValueOnce([{ firstName: "Bob", lastName: "X" }])
    mockTransactionCount.mockResolvedValue(0)
    mockPrismaTransaction.mockImplementation(async (fn: Function) =>
      fn({
        person: { updateMany: mockPersonUpdateMany },
        transaction: { updateMany: mockTransactionUpdateMany },
        membershipApplication: { updateMany: mockMembershipUpdateMany },
        sundaySchoolRegistration: { updateMany: jest.fn() },
        familyUpdateInvite: { updateMany: mockInviteUpdateMany },
        familyUpdateSubmission: { updateMany: mockSubmissionUpdateMany },
        followUpTask: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        fundraiserEntry: { count: jest.fn().mockResolvedValue(0) },
        family: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), findUniqueOrThrow: jest.fn().mockResolvedValue({ name: "Old" }), delete: mockFamilyDelete },
      })
    )
    mockPersonUpdateMany.mockResolvedValue({ count: 1 })
    mockTransactionUpdateMany.mockResolvedValue({ count: 0 })
    mockMembershipUpdateMany.mockResolvedValue({ count: 0 })
    mockFamilyDelete.mockResolvedValue({})
    expect(await mergeFamilies(1, 2)).toEqual({ success: true, fundraiser: { moved: 0, folded: 0, unlinked: 0 } })
    expect(revalidatePath).toHaveBeenCalledWith("/families/2")
    expect(revalidatePath).toHaveBeenCalledWith("/families/1")
  })

  it("refuses the merge when a self-update was submitted after the preview, taking the submission lock first", async () => {
    mockFamilyFindUnique
      .mockResolvedValueOnce({ id: 1, name: "Source", memberNo: "C1" })
      .mockResolvedValueOnce({ id: 2, name: "Target", memberNo: "C2" })
    mockPersonFindMany.mockResolvedValue([])
    mockTransactionCount.mockResolvedValue(0)
    const familyUpdateMany = jest.fn().mockResolvedValue({ count: 2 })
    mockPrismaTransaction.mockImplementation(async (fn: Function) =>
      fn({ family: { updateMany: familyUpdateMany, delete: mockFamilyDelete } })
    )
    ;(lockMergeSubmissions as jest.Mock).mockResolvedValueOnce(1)
    const r = await mergeFamilies(1, 2)
    expect(r.error).toMatch(/self-update was submitted/i)
    expect(lockMergeSubmissions).toHaveBeenCalledWith(expect.anything(), 1, 2)
    expect(familyUpdateMany).not.toHaveBeenCalled()
    expect(mockFamilyDelete).not.toHaveBeenCalled()
  })
})
