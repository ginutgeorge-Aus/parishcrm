/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: {
    familyUpdateSubmission: { count: jest.fn().mockResolvedValue(2) },
    membershipApplication: { count: jest.fn().mockResolvedValue(3) },
    groupMemberRequest: { count: jest.fn().mockResolvedValue(4) },
  },
}))

import { prisma } from "@/lib/prisma"
import { countPendingFamilyUpdates, countPendingGroupRequests, countPendingMemberships } from "@/lib/pendingUpdates"

describe("pending counts", () => {
  it("counts pending family updates for non-archived families", async () => {
    await expect(countPendingFamilyUpdates()).resolves.toBe(2)
    expect(prisma.familyUpdateSubmission.count).toHaveBeenCalledWith({
      where: { status: "PENDING", family: { archivedAt: null } },
    })
  })

  it("counts PENDING membership applications", async () => {
    await expect(countPendingMemberships()).resolves.toBe(3)
    expect(prisma.membershipApplication.count).toHaveBeenCalledWith({ where: { status: "PENDING" } })
  })

  it("counts every pending group add request, archived groups and people included", async () => {
    await expect(countPendingGroupRequests()).resolves.toBe(4)
    expect(prisma.groupMemberRequest.count).toHaveBeenCalledWith()
  })
})
