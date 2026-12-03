/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { markWaitlistNotified } from "@/lib/actions/waitlist"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { logAuditTx } from "@/lib/audit"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    waitlist: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
  }
  // The action runs the write + audit row in one transaction; the mock tx is the client itself.
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))
  return { prisma }
})

const mockSession = (role: string) =>
  (auth as jest.Mock).mockResolvedValue({ user: { role, id: "1" } })

beforeEach(() => { jest.clearAllMocks() })

describe("markWaitlistNotified", () => {
  it("returns error for VIEWER", async () => {
    mockSession("VIEWER")
    const result = await markWaitlistNotified(1, 1, true)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("returns error when waitlist belongs to a different event (IDOR guard)", async () => {
    mockSession("ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 99 })
    const result = await markWaitlistNotified(1, 1, true)
    expect(result).toEqual({ error: "Waitlist entry not found" })
    expect(prisma.waitlist.updateMany).not.toHaveBeenCalled()
  })

  it("sets notifiedAt when notified=true", async () => {
    mockSession("OFFICE_ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 1 })
    ;(prisma.waitlist.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await markWaitlistNotified(5, 1, true)
    expect(prisma.waitlist.updateMany).toHaveBeenCalledWith({
      where: { id: 5, eventId: 1 },
      data: { notifiedAt: expect.any(Date) },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "WAITLIST_NOTIFIED", "Waitlist", 5, { eventId: 1 })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/waitlist")
  })

  it("clears notifiedAt when notified=false", async () => {
    mockSession("ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 1 })
    ;(prisma.waitlist.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await markWaitlistNotified(5, 1, false)
    expect(prisma.waitlist.updateMany).toHaveBeenCalledWith({
      where: { id: 5, eventId: 1 },
      data: { notifiedAt: null },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "WAITLIST_NOTIFIED", "Waitlist", 5, { eventId: 1 })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/waitlist")
  })

  it("fails closed with the audit error when the in-transaction audit write fails", async () => {
    mockSession("ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 1 })
    ;(prisma.waitlist.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db"))
    const result = await markWaitlistNotified(5, 1, true)
    expect(result).toEqual({ error: expect.stringContaining("audit log") })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("returns not-found when the row is deleted between read and write", async () => {
    mockSession("ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 1 })
    ;(prisma.waitlist.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const result = await markWaitlistNotified(5, 1, true)
    expect(result).toEqual({ error: "Waitlist entry not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

// AUD-4-13: runtime argument checks
describe("markWaitlistNotified runtime argument checks", () => {
  it.each([0, -1, 1.5, Number.NaN, 2 ** 31, "2" as unknown as number, [2] as unknown as number])("rejects invalid ids %p", async (v) => {
    mockSession("ADMIN")
    expect(await markWaitlistNotified(v, 1, true)).toEqual({ error: "Waitlist entry not found" })
    expect(await markWaitlistNotified(1, v, true)).toEqual({ error: "Waitlist entry not found" })
    expect(prisma.waitlist.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a non-boolean notified flag", async () => {
    mockSession("ADMIN")
    expect(await markWaitlistNotified(1, 1, "false" as unknown as boolean)).toEqual({ error: "Invalid request" })
    expect(prisma.waitlist.findUnique).not.toHaveBeenCalled()
  })
})

describe("markWaitlistNotified serialization conflict", () => {
  it("returns a retry message when the transaction hits P2034", async () => {
    mockSession("ADMIN")
    ;(prisma.waitlist.findUnique as jest.Mock).mockResolvedValue({ eventId: 1 })
    ;(prisma.waitlist.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
    expect(await markWaitlistNotified(5, 1, true)).toEqual({ error: "Another change was in progress. Please try again." })
  })
})
