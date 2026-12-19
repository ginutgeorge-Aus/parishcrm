/** @jest-environment node */
jest.mock("server-only", () => ({}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolMessage: { findMany: jest.fn() },
    sundaySchoolMessageRecipient: { groupBy: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({
  decrypt: jest.fn((v: string) => {
    if (v === "enc:bad") throw new Error("bad key")
    return v.replace(/^enc:/, "")
  }),
}))

import { prisma } from "@/lib/prisma"
import { loadSsMessageHistory } from "@/lib/sundaySchoolMessageHistory"

const p = prisma as unknown as {
  sundaySchoolMessage: { findMany: jest.Mock }
  sundaySchoolMessageRecipient: { groupBy: jest.Mock }
}
const at = new Date("2026-12-01T00:00:00Z")

beforeEach(() => jest.clearAllMocks())

describe("loadSsMessageHistory", () => {
  it("returns [] without a count query when the class has no messages", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([])
    expect(await loadSsMessageHistory(3)).toEqual([])
    expect(p.sundaySchoolMessageRecipient.groupBy).not.toHaveBeenCalled()
  })

  it("decrypts bodies, tallies status per message, and labels a removed sender", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([
      { id: 2, subject: "enc:B", body: "enc:second", createdAt: at, sentBy: null },
      { id: 1, subject: "A", body: "enc:first", createdAt: at, sentBy: { name: "Sam" } },
    ])
    p.sundaySchoolMessageRecipient.groupBy.mockResolvedValue([
      { messageId: 1, status: "SENT", _count: { _all: 3 } },
      { messageId: 1, status: "FAILED", _count: { _all: 1 } },
      { messageId: 2, status: "PENDING", _count: { _all: 2 } },
    ])
    const out = await loadSsMessageHistory(3)
    expect(p.sundaySchoolMessage.findMany.mock.calls[0][0].where).toEqual({ classId: 3 })
    expect(out).toEqual([
      { id: 2, subject: "B", body: "second", createdAt: at, sentBy: "Removed user", counts: { PENDING: 2 } },
      { id: 1, subject: "A", body: "first", createdAt: at, sentBy: "Sam", counts: { SENT: 3, FAILED: 1 } },
    ])
  })

  it("shows a legacy plaintext subject as is and a placeholder for an undecryptable one", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([
      { id: 2, subject: "Plain old subject", body: "enc:x", createdAt: at, sentBy: null },
      { id: 1, subject: "enc:bad", body: "enc:y", createdAt: at, sentBy: null },
    ])
    p.sundaySchoolMessageRecipient.groupBy.mockResolvedValue([])
    const out = await loadSsMessageHistory(3)
    expect(out.map((m) => m.subject)).toEqual(["Plain old subject", "(message text unavailable)"])
  })

  it("shows a placeholder instead of failing when a body cannot be decrypted", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([{ id: 1, subject: "A", body: "enc:bad", createdAt: at, sentBy: { name: "Sam" } }])
    p.sundaySchoolMessageRecipient.groupBy.mockResolvedValue([])
    const [m] = await loadSsMessageHistory(3)
    expect(m.body).toBe("(message text unavailable)")
    expect(m.counts).toEqual({})
  })
})
