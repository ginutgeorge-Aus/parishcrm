/** @jest-environment node */
import { sweepExpiredCheckouts, PAYLOAD_GRACE_MS } from "@/lib/checkoutSweep"

jest.mock("@/lib/prisma", () => ({ prisma: { checkoutSession: { updateMany: jest.fn() } } }))
const { prisma } = require("@/lib/prisma")
jest.mock("@/lib/fundraiserCheckout", () => ({ expireStaleFundraiserCheckouts: jest.fn() }))
const { expireStaleFundraiserCheckouts } = require("@/lib/fundraiserCheckout")

it("retries expiry of stale-priced fundraiser checkouts each run (#1006)", async () => {
  expireStaleFundraiserCheckouts.mockResolvedValueOnce(4)
  const res = await sweepExpiredCheckouts()
  expect(expireStaleFundraiserCheckouts).toHaveBeenCalledTimes(1)
  expect(res.staleFundraiser).toBe(4)
})

// bearerOk moved to @/lib/cronAuth (single shared impl) — see cronAuth.test.ts.

beforeEach(() => {
  jest.clearAllMocks()
  prisma.checkoutSession.updateMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 3 }).mockResolvedValueOnce({ count: 0 }) // scrub, expire, then linked-COMPLETED scrub
})

it("expires OPEN sessions past expiresAt but keeps the payload so a late Stripe confirmation can still be claimed", async () => {
  const res = await sweepExpiredCheckouts()
  expect(res.expired).toBe(3)
  const arg = prisma.checkoutSession.updateMany.mock.calls[1][0]
  expect(arg.where.status).toBe("OPEN")
  expect(arg.where.expiresAt.lt).toBeInstanceOf(Date)
  // payload kept; expiredAt stamped with the moment of expiry so the 72h grace window runs from
  // then, not from the original Stripe expiry. expiresAt is left untouched (#813).
  expect(arg.data).toEqual({ status: "EXPIRED", expiredAt: expect.any(Date) })
  expect(Math.abs(arg.data.expiredAt.getTime() - Date.now())).toBeLessThan(5000)
})

it("scrubs the payload of rows expired more than 72h ago", async () => {
  const before = Date.now()
  const res = await sweepExpiredCheckouts()
  expect(res.scrubbed).toBe(2)
  expect(PAYLOAD_GRACE_MS).toBe(72 * 60 * 60 * 1000)
  const arg = prisma.checkoutSession.updateMany.mock.calls[0][0]
  expect(arg.where.status).toBe("EXPIRED")
  expect(arg.where.payload).toEqual({ not: "" })
  // new rows window on expiredAt; rows EXPIRED before the column existed (expiredAt null) fall back to expiresAt
  const [byExpiredAt, legacy] = arg.where.OR
  expect(byExpiredAt).toEqual({ expiredAt: { lt: expect.any(Date) } })
  expect(legacy).toEqual({ expiredAt: null, expiresAt: { lt: expect.any(Date) } })
  expect(legacy.expiresAt.lt.getTime()).toBe(byExpiredAt.expiredAt.lt.getTime())
  const cutoff = byExpiredAt.expiredAt.lt.getTime()
  expect(cutoff).toBeLessThanOrEqual(Date.now() - PAYLOAD_GRACE_MS)
  expect(cutoff).toBeGreaterThanOrEqual(before - PAYLOAD_GRACE_MS)
  expect(arg.data).toEqual({ payload: "" }) // PII scrubbed
})

it("blanks the payload of COMPLETED rows already linked to a registration, after a grace (AUD-4-26)", async () => {
  prisma.checkoutSession.updateMany.mockReset()
  prisma.checkoutSession.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 5 })
  const res = await sweepExpiredCheckouts()
  expect(res.scrubbed).toBe(5)
  const arg = prisma.checkoutSession.updateMany.mock.calls[2][0]
  expect(arg.where).toEqual({ status: "COMPLETED", publicToken: { not: null }, payload: { not: "" }, completedAt: { lt: expect.any(Date) } })
  expect(arg.data).toEqual({ payload: "" })
})

it("scrubs before expiring, so rows newly marked EXPIRED this run keep their payload until the next run", async () => {
  await sweepExpiredCheckouts()
  const [first, second] = prisma.checkoutSession.updateMany.mock.calls.map((c: unknown[]) => (c[0] as { data: unknown }).data)
  expect(first).toEqual({ payload: "" })
  expect(second).toEqual({ status: "EXPIRED", expiredAt: expect.any(Date) })
})

describe("pay-now late-claim time bound (#3371)", () => {
  const { isPayNowLateClaimable, payNowLateClaimableWhere, PAYLOAD_GRACE_MS } = jest.requireActual("@/lib/checkoutSweep")
  const now = 1_000_000_000_000

  it("claimable inside the grace window, not after", () => {
    const row = (age: number) => ({ status: "EXPIRED", registrationId: 3, expiresAt: new Date(now - age) })
    expect(isPayNowLateClaimable(row(PAYLOAD_GRACE_MS - 1), now)).toBe(true)
    expect(isPayNowLateClaimable(row(PAYLOAD_GRACE_MS + 1), now)).toBe(false)
  })

  it("window runs from expiredAt when set, falling back to expiresAt for legacy rows", () => {
    const old = new Date(now - PAYLOAD_GRACE_MS * 2)
    const recent = new Date(now - 1000)
    expect(isPayNowLateClaimable({ status: "EXPIRED", registrationId: 3, expiresAt: old, expiredAt: recent }, now)).toBe(true)
    expect(isPayNowLateClaimable({ status: "EXPIRED", registrationId: 3, expiresAt: recent, expiredAt: old }, now)).toBe(false)
    expect(isPayNowLateClaimable({ status: "EXPIRED", registrationId: 3, expiresAt: old, expiredAt: null }, now)).toBe(false)
  })

  it("never claimable when not EXPIRED or without a registration", () => {
    const fresh = new Date(now)
    expect(isPayNowLateClaimable({ status: "OPEN", registrationId: 3, expiresAt: fresh }, now)).toBe(false)
    expect(isPayNowLateClaimable({ status: "EXPIRED", registrationId: null, expiresAt: fresh }, now)).toBe(false)
  })

  it("where fragment carries the same cutoff", () => {
    expect(payNowLateClaimableWhere(now)).toEqual({
      status: "EXPIRED",
      registrationId: { not: null },
      OR: [
        { expiredAt: { gte: new Date(now - PAYLOAD_GRACE_MS) } },
        { expiredAt: null, expiresAt: { gte: new Date(now - PAYLOAD_GRACE_MS) } },
      ],
    })
  })
})
