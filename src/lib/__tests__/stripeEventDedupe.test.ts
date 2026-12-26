/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: { stripeEvent: { create: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() } },
}))
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }))

import { claimStripeEvent, completeStripeEvent, releaseStripeEvent } from "@/lib/stripeEventDedupe"
const { prisma } = require("@/lib/prisma")
const { logger } = require("@/lib/logger")

beforeEach(() => jest.resetAllMocks())

describe("claimStripeEvent", () => {
  it("inserts the id with a claim token and returns it for the winner", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    const r = await claimStripeEvent("evt_1", 0.5)
    expect(r).toEqual({ kind: "claimed", token: expect.any(String) })
    expect(prisma.stripeEvent.create).toHaveBeenCalledWith({ data: { id: "evt_1", processedAt: expect.any(Date), claimToken: (r as { token: string }).token } })
  })
  it("#1233: two same-millisecond claims get different tokens (a shared Date token let one release the other)", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-22T00:00:00.000Z"))
    try {
      // First delivery inserts; the second's insert errors (not P2002), so it fails open with its own attempted token.
      prisma.stripeEvent.create.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("connection reset"))
      const a = await claimStripeEvent("evt_1", 0.5)
      const b = await claimStripeEvent("evt_1", 0.5)
      const attempted = (n: number) => prisma.stripeEvent.create.mock.calls[n][0].data.claimToken
      expect(a).toEqual({ kind: "claimed", token: attempted(0) })
      expect(b).toEqual({ kind: "claimed", token: attempted(1) })
      expect(attempted(0)).not.toBe(attempted(1))
    } finally {
      jest.useRealTimers()
    }
  })
  it("#1233: a takeover after the lease mints a token different from the first owner's", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-22T00:00:00.000Z"))
    try {
      prisma.stripeEvent.create.mockResolvedValueOnce({}).mockRejectedValueOnce({ code: "P2002" })
      prisma.stripeEvent.updateMany.mockResolvedValue({ count: 1 })
      const a = await claimStripeEvent("evt_1", 0.5)
      jest.setSystemTime(new Date("2026-12-22T00:06:00.000Z")) // past the 5-minute lease
      const b = await claimStripeEvent("evt_1", 0.5)
      expect(a).toEqual({ kind: "claimed", token: expect.any(String) })
      expect(b).toEqual({ kind: "claimed", token: expect.any(String) })
      expect((a as { token: string }).token).not.toBe((b as { token: string }).token)
    } finally {
      jest.useRealTimers()
    }
  })
  it("is busy on P2002 when the live claim is unfinished and not stale (no takeover)", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 0 })
    prisma.stripeEvent.findUnique.mockResolvedValue({ completedAt: null })
    expect(await claimStripeEvent("evt_1", 0.5)).toEqual({ kind: "busy" })
    expect(prisma.stripeEvent.updateMany).toHaveBeenCalledWith({
      where: { id: "evt_1", completedAt: null, processedAt: { lt: expect.any(Date) } },
      data: { processedAt: expect.any(Date), claimToken: expect.any(String) },
    })
  })
  it("is busy when the row vanished between the takeover and the lookup", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 0 })
    prisma.stripeEvent.findUnique.mockResolvedValue(null)
    expect(await claimStripeEvent("evt_1", 0.5)).toEqual({ kind: "busy" })
  })
  it("is completed on P2002 when a handler already finished", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 0 })
    prisma.stripeEvent.findUnique.mockResolvedValue({ completedAt: new Date() })
    expect(await claimStripeEvent("evt_1", 0.5)).toEqual({ kind: "completed" })
  })
  it("takes over a stale, never-completed claim and returns the new token", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 1 })
    const r = await claimStripeEvent("evt_1", 0.5)
    expect(r).toEqual({ kind: "claimed", token: expect.any(String) })
    expect(prisma.stripeEvent.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { processedAt: expect.any(Date), claimToken: (r as { token: string }).token } }))
    const firstAttempt = (prisma.stripeEvent.create.mock.calls[0][0] as { data: { claimToken: string } }).data.claimToken
    expect((r as { token: string }).token).not.toBe(firstAttempt)
  })
  it("lets a duplicate delivery take over a stale claim, with a token different from the first owner's", async () => {
    prisma.stripeEvent.create.mockResolvedValueOnce({}).mockRejectedValueOnce({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 1 })
    const first = await claimStripeEvent("evt_1", 0.5)
    const second = await claimStripeEvent("evt_1", 0.5)
    expect(first).toEqual({ kind: "claimed", token: expect.any(String) })
    expect(second).toEqual({ kind: "claimed", token: expect.any(String) })
    expect((second as { token: string }).token).not.toBe((first as { token: string }).token)
    expect(prisma.stripeEvent.updateMany).toHaveBeenCalledTimes(1)
  })
  it("is busy (never a duplicate ack), warned, when the takeover query errors", async () => {
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockRejectedValue(new Error("down"))
    expect(await claimStripeEvent("evt_1", 0.5)).toEqual({ kind: "busy" })
    expect(logger.warn).toHaveBeenCalled()
  })
  it("fails open on any other DB error but keeps the token, as the insert may have committed", async () => {
    prisma.stripeEvent.create.mockRejectedValue(new Error("down"))
    expect(await claimStripeEvent("evt_1", 0.5)).toEqual({ kind: "claimed", token: expect.any(String) })
    expect(logger.warn).toHaveBeenCalled()
  })
  it("processes without touching the DB for a missing id", async () => {
    expect(await claimStripeEvent(undefined)).toEqual({ kind: "claimed", token: null })
    expect(prisma.stripeEvent.create).not.toHaveBeenCalled()
  })
  it("processes without touching the DB for a non-string or empty id", async () => {
    expect(await claimStripeEvent(42)).toEqual({ kind: "claimed", token: null })
    expect(await claimStripeEvent("")).toEqual({ kind: "claimed", token: null })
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
  it("still claims when the prune fails", async () => {
    prisma.stripeEvent.create.mockResolvedValue({})
    prisma.stripeEvent.deleteMany.mockRejectedValue(new Error("down"))
    expect(await claimStripeEvent("evt_1", 0.001)).toEqual({ kind: "claimed", token: expect.any(String) })
  })
})

const TOKEN = "11111111-1111-4111-8111-111111111111"

describe("releaseStripeEvent", () => {
  it("deletes only the claim row the caller owns", async () => {
    prisma.stripeEvent.deleteMany.mockResolvedValue({ count: 1 })
    await releaseStripeEvent("evt_1", TOKEN)
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { id: "evt_1", claimToken: TOKEN } })
  })
  it("never throws on a DB error", async () => {
    prisma.stripeEvent.deleteMany.mockRejectedValue(new Error("down"))
    await expect(releaseStripeEvent("evt_1", TOKEN)).resolves.toBeUndefined()
  })
  it("does nothing for a missing id or when no claim is owned (fail-open)", async () => {
    await releaseStripeEvent(undefined, TOKEN)
    await releaseStripeEvent(7, TOKEN)
    await releaseStripeEvent("evt_1", null)
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
  })
})

describe("completeStripeEvent", () => {
  it("stamps completedAt only on the caller's own claim", async () => {
    prisma.stripeEvent.updateMany.mockResolvedValue({ count: 1 })
    await completeStripeEvent("evt_1", TOKEN)
    expect(prisma.stripeEvent.updateMany).toHaveBeenCalledWith({ where: { id: "evt_1", claimToken: TOKEN }, data: { completedAt: expect.any(Date) } })
  })
  it("never throws, warns on a DB error", async () => {
    prisma.stripeEvent.updateMany.mockRejectedValue(new Error("down"))
    await expect(completeStripeEvent("evt_1", TOKEN)).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalled()
  })
  it("ignores a non-string id or a missing token", async () => {
    await completeStripeEvent(undefined, TOKEN)
    await completeStripeEvent("evt_1", null)
    expect(prisma.stripeEvent.updateMany).not.toHaveBeenCalled()
  })
})
