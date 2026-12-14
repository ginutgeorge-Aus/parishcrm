/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: { stripeEvent: { create: jest.fn(), deleteMany: jest.fn() } },
}))
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }))

import { claimStripeEvent, releaseStripeEvent } from "@/lib/stripeEventDedupe"
const { prisma } = require("@/lib/prisma")
const { logger } = require("@/lib/logger")

beforeEach(() => jest.resetAllMocks())

describe("claimStripeEvent", () => {
  it("inserts the id and returns true for the winner", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    expect(await claimStripeEvent("evt_1", 0.5)).toBe(true)
    expect(prisma.stripeEvent.create).toHaveBeenCalledWith({ data: { id: "evt_1" } })
  })
  it("returns false on a unique violation (P2002): another delivery holds the claim", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    expect(await claimStripeEvent("evt_1", 0.5)).toBe(false)
  })
  it("fails open (true, warned) on any other DB error", async () => {
    prisma.stripeEvent.create.mockRejectedValue(new Error("down"))
    expect(await claimStripeEvent("evt_1", 0.5)).toBe(true)
    expect(logger.warn).toHaveBeenCalled()
  })
  it("returns true without touching the DB for a missing id", async () => {
    expect(await claimStripeEvent(undefined)).toBe(true)
    expect(prisma.stripeEvent.create).not.toHaveBeenCalled()
  })
  it("returns true without touching the DB for a non-string id", async () => {
    expect(await claimStripeEvent(42)).toBe(true)
    expect(await claimStripeEvent("")).toBe(true)
    expect(prisma.stripeEvent.create).not.toHaveBeenCalled()
  })
  it("prunes old rows on a small sample of claims only", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    prisma.stripeEvent.deleteMany.mockResolvedValue({ count: 0 })
    await claimStripeEvent("evt_1", 0.5)
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
    await claimStripeEvent("evt_2", 0.001)
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { processedAt: { lt: expect.any(Date) } } })
  })
  it("still returns true when the prune fails", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    prisma.stripeEvent.deleteMany.mockRejectedValue(new Error("down"))
    expect(await claimStripeEvent("evt_1", 0.001)).toBe(true)
  })
})

describe("releaseStripeEvent", () => {
  it("deletes the claim row", async () => {
    prisma.stripeEvent.deleteMany.mockResolvedValue({ count: 1 })
    await releaseStripeEvent("evt_1")
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { id: "evt_1" } })
  })
  it("never throws on a DB error", async () => {
    prisma.stripeEvent.deleteMany.mockRejectedValue(new Error("down"))
    await expect(releaseStripeEvent("evt_1")).resolves.toBeUndefined()
  })
  it("does nothing for a missing or non-string id", async () => {
    await releaseStripeEvent(undefined)
    await releaseStripeEvent(7)
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
  })
})
