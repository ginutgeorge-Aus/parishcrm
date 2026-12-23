const mockSend = jest.fn()
jest.mock("server-only", () => ({}))
jest.mock("@/lib/email", () => ({ sendWaitlistSeatEmail: (...a: unknown[]) => mockSend(...a) }))
jest.mock("@/lib/emailTemplateStore", () => ({ getChurchName: jest.fn().mockResolvedValue("Test Church") }))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: (v: string) => v.replace(/^enc:/, "") }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    event: { findUnique: jest.fn() },
    registrationItem: { findMany: jest.fn(), aggregate: jest.fn() },
    registration: { findMany: jest.fn() },
    waitlist: { findMany: jest.fn(), updateMany: jest.fn() },
  },
}))

import { prisma } from "@/lib/prisma"
import { notifyWaitlistAfterCancel } from "@/lib/waitlistAutoNotify"

const db = prisma as unknown as {
  event: { findUnique: jest.Mock }
  registrationItem: { findMany: jest.Mock; aggregate: jest.Mock }
  registration: { findMany: jest.Mock }
  waitlist: { findMany: jest.Mock; updateMany: jest.Mock }
}

describe("notifyWaitlistAfterCancel", () => {
  beforeEach(() => {
    jest.resetAllMocks()
    process.env.AUTH_URL = "https://crm.example.org"
    db.event.findUnique.mockResolvedValue({ title: "Dinner", slug: "dinner" })
    db.registrationItem.findMany.mockResolvedValue([{ ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } }])
    db.registrationItem.aggregate.mockResolvedValue({ _sum: { quantity: 9 } })
    db.registration.findMany.mockResolvedValue([])
    db.waitlist.updateMany.mockResolvedValue({ count: 1 })
    mockSend.mockResolvedValue(undefined)
  })

  it("emails the oldest entrant for one free seat and marks them notified", async () => {
    db.waitlist.findMany
      .mockResolvedValueOnce([]) // notified holds
      .mockResolvedValueOnce([{ id: 1, name: "Sam", email: "enc:sam@example.com" }])
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(1)
    expect(db.waitlist.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: { createdAt: "asc" }, take: 11 }))
    expect(mockSend).toHaveBeenCalledWith("sam@example.com", expect.objectContaining({ eventUrl: "https://crm.example.org/e/dinner", ticketName: "Adult" }))
  })

  it("does nothing when held seats leave no free seat", async () => {
    db.waitlist.findMany.mockResolvedValueOnce([{ emailHash: "h1" }])
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it("skips unlimited ticket types", async () => {
    db.registrationItem.findMany.mockResolvedValue([{ ticketTypeId: 5, ticketType: { name: "Adult", capacity: null } }])
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
    expect(db.waitlist.findMany).not.toHaveBeenCalled()
  })

  it("skips events without a public slug", async () => {
    db.event.findUnique.mockResolvedValue({ title: "Staff", slug: null })
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
  })

  it("does not send when another process already claimed the entry", async () => {
    db.waitlist.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 1, name: "Sam", email: "enc:sam@example.com" }])
    db.waitlist.updateMany.mockResolvedValue({ count: 0 })
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it("releases the claim when the send fails and never throws", async () => {
    db.waitlist.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 1, name: "Sam", email: "enc:sam@example.com" }])
    mockSend.mockRejectedValue(new Error("smtp"))
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
    expect(db.waitlist.updateMany).toHaveBeenLastCalledWith({ where: { id: 1 }, data: { notifiedAt: null } })
  })

  it("skips closed events", async () => {
    db.event.findUnique.mockResolvedValue({ title: "Dinner", slug: "dinner", registrationClosed: true, registrationDeadline: null })
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(0)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it("moves on to the next entrant when one address fails", async () => {
    db.waitlist.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 1, name: "Bad", email: "enc:bad@example.com" },
      { id: 2, name: "Sam", email: "enc:sam@example.com" },
    ])
    mockSend.mockRejectedValueOnce(new Error("smtp")).mockResolvedValueOnce(undefined)
    expect(await notifyWaitlistAfterCancel(1, 7)).toBe(1)
    expect(mockSend).toHaveBeenCalledTimes(2)
  })

  it("swallows unexpected DB errors", async () => {
    db.event.findUnique.mockRejectedValue(new Error("db down"))
    await expect(notifyWaitlistAfterCancel(1, 7)).resolves.toBe(0)
  })
})
