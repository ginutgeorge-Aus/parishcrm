/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: { stripeEvent: { findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn() } },
}))
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }))

import { hasProcessedStripeEvent, markStripeEventProcessed } from "@/lib/stripeEventDedupe"
const { prisma } = require("@/lib/prisma")

beforeEach(() => jest.resetAllMocks())

describe("hasProcessedStripeEvent", () => {
  it("is true when the id is stored", async () => {
    prisma.stripeEvent.findUnique.mockResolvedValue({ id: "evt_1" })
    expect(await hasProcessedStripeEvent("evt_1")).toBe(true)
    expect(prisma.stripeEvent.findUnique).toHaveBeenCalledWith({ where: { id: "evt_1" }, select: { id: true } })
  })
  it("is false when absent", async () => {
    prisma.stripeEvent.findUnique.mockResolvedValue(null)
    expect(await hasProcessedStripeEvent("evt_2")).toBe(false)
  })
  it("fails open (false) on a DB error so the event is still processed", async () => {
    prisma.stripeEvent.findUnique.mockRejectedValue(new Error("down"))
    expect(await hasProcessedStripeEvent("evt_3")).toBe(false)
  })
  it("is false without a lookup for a missing or non-string id", async () => {
    expect(await hasProcessedStripeEvent(undefined)).toBe(false)
    expect(prisma.stripeEvent.findUnique).not.toHaveBeenCalled()
  })
})

describe("markStripeEventProcessed", () => {
  it("stores the id", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    await markStripeEventProcessed("evt_1", 0.5)
    expect(prisma.stripeEvent.create).toHaveBeenCalledWith({ data: { id: "evt_1" } })
  })
  it("never throws (duplicate or DB error)", async () => {
    prisma.stripeEvent.create.mockRejectedValue(new Error("P2002"))
    await expect(markStripeEventProcessed("evt_1", 0.5)).resolves.toBeUndefined()
  })
  it("prunes old rows on a small sample of calls only", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    prisma.stripeEvent.deleteMany.mockResolvedValue({ count: 0 })
    await markStripeEventProcessed("evt_1", 0.5)
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
    await markStripeEventProcessed("evt_2", 0.001)
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { processedAt: { lt: expect.any(Date) } } })
  })
})
