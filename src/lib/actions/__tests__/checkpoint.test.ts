import { markWorking, markBroken } from "@/lib/actions/checkpoint"
import { TEST_CHECKPOINTS } from "@/lib/testCheckpoints"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { revalidatePath } from "next/cache"
import { createIssue } from "@/lib/github"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/github", () => ({ createIssue: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    checkpointResult: { upsert: jest.fn() },
    report: { create: jest.fn() },
    $transaction: jest.fn(),
  }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
  return { prisma: m }
})

const mockAuth = auth as jest.Mock
const mockCreateIssue = createIssue as jest.Mock
const mockUpsert = prisma.checkpointResult.upsert as jest.Mock
const mockReportCreate = prisma.report.create as jest.Mock
const validId = TEST_CHECKPOINTS[0].id

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN", name: "Admin" } })
})

describe("markWorking", () => {
  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "VIEWER" } })
    expect(await markWorking(validId)).toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each(["7abc", "abc", "", "0"])("fails closed on malformed session id %p", async (id) => {
    mockAuth.mockResolvedValue({ user: { id, role: "ADMIN", name: "Admin" } })
    expect(await markWorking(validId)).toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects unknown checkpoint", async () => {
    expect(await markWorking("nope")).toEqual({ error: "Unknown checkpoint" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("upserts WORKING for a known checkpoint", async () => {
    mockUpsert.mockResolvedValue({})
    const res = await markWorking(validId)
    expect(res).toEqual({ success: "Marked working" })
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { checkpointId: validId },
        create: expect.objectContaining({ checkpointId: validId, status: "WORKING", testedById: 1 }),
        update: expect.objectContaining({ status: "WORKING", testedById: 1 }),
      }),
    )
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "CHECKPOINT_VERIFIED", "CheckpointResult", undefined, { checkpointId: validId })
  })

  it("returns the audit error (nothing saved) when the in-transaction audit write fails", async () => {
    mockUpsert.mockResolvedValue({})
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await markWorking(validId)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("maps a serialization conflict to a retry message", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await markWorking(validId)).toEqual({ error: "Another change was in progress. Please try again." })
  })
})

describe("markBroken", () => {
  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "PASTOR" } })
    expect(await markBroken(validId, "broke")).toEqual({ error: "Unauthorized" })
  })

  it("fails closed on a malformed session id (no issue filed)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "7abc", role: "ADMIN", name: "Admin" } })
    expect(await markBroken(validId, "broke")).toEqual({ error: "Unauthorized" })
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })

  it("rejects unknown checkpoint", async () => {
    expect(await markBroken("nope", "broke")).toEqual({ error: "Unknown checkpoint" })
  })

  it("rejects empty note", async () => {
    expect(await markBroken(validId, "   ")).toEqual({ error: "A note is required" })
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })

  it("files issue, writes report + result on success", async () => {
    mockCreateIssue.mockResolvedValue({ number: 42 })
    mockUpsert.mockResolvedValue({})
    mockReportCreate.mockResolvedValue({})
    const res = await markBroken(validId, "button does nothing")
    expect(res).toEqual({ success: "Filed as issue #42" })
    expect(mockCreateIssue).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ["bug"] }),
    )
    expect(mockReportCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "BUG", issueNumber: 42, userId: 1 }),
      }),
    )
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ status: "BROKEN", issueNumber: 42 }),
      }),
    )
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "CHECKPOINT_FAILED", "Report", 42, { checkpointId: validId })
  })

  it("AUD-5-54: the issue names the reporter as `user #<id>` only (no name or role)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN", name: "Sam Secret", email: "sam@example.org" } })
    mockCreateIssue.mockResolvedValue({ number: 43 })
    mockUpsert.mockResolvedValue({})
    mockReportCreate.mockResolvedValue({})
    await markBroken(validId, "button does nothing")
    const { title, body } = mockCreateIssue.mock.calls[0][0] as { title: string; body: string }
    expect(body).toContain("- Reported by: user #1\n")
    for (const leaked of ["Sam", "Secret", "sam@example.org", "ADMIN"]) {
      expect(body).not.toContain(leaked)
      expect(title).not.toContain(leaked)
    }
  })

  it("returns the audit error when the in-transaction audit write fails after the issue is filed", async () => {
    mockCreateIssue.mockResolvedValue({ number: 42 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await markBroken(validId, "button does nothing")).toEqual({
      error: "Issue #42 was filed, but the result could not be recorded here. Please don't mark it again; contact an administrator.",
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("writes nothing when issue filing fails", async () => {
    mockCreateIssue.mockRejectedValue(new Error("GitHub 401 token leak"))
    const res = await markBroken(validId, "broke")
    expect(res).toEqual({ error: "Could not file the bug. Try again later." })
    expect(mockReportCreate).not.toHaveBeenCalled()
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})
