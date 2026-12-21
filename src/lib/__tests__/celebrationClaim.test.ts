import { claimCelebrationSend, occasionSendDate, daysUntilNextOccurrence, BIRTHDAY_ACTION } from "@/lib/celebrationClaim"
import { prisma } from "@/lib/prisma"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    celebrationSend: { create: jest.fn(), updateMany: jest.fn() },
  },
}))

const create = prisma.celebrationSend.create as jest.Mock
const updateMany = prisma.celebrationSend.updateMany as jest.Mock

function p2002() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
}

beforeEach(() => {
  jest.clearAllMocks()
})

test("a fresh create wins the claim", async () => {
  create.mockResolvedValueOnce({ id: 1 })
  expect(await claimCelebrationSend(1, BIRTHDAY_ACTION, "2026-06-15")).toBe(true)
  expect(updateMany).not.toHaveBeenCalled()
})

test("AUD-5-51: a stale-lease PENDING slot is marked UNKNOWN and NOT reclaimed (no resend)", async () => {
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValueOnce({ count: 1 })

  const before = Date.now()
  const won = await claimCelebrationSend(1, BIRTHDAY_ACTION, "2026-06-15")
  const after = Date.now()

  expect(won).toBe(false)
  expect(updateMany).toHaveBeenCalledTimes(1)
  const { where, data } = updateMany.mock.calls[0][0]
  expect(data).toEqual({ status: "UNKNOWN" })
  expect(where.status).toBe("PENDING")
  // Cutoff is ~10 min in the past, so a fresh in-flight PENDING never matches.
  const staleBefore: Date = where.updatedAt.lt
  expect(staleBefore.getTime()).toBeGreaterThanOrEqual(before - 10 * 60 * 1000 - 5)
  expect(staleBefore.getTime()).toBeLessThanOrEqual(after - 10 * 60 * 1000 + 5)
})

test("a collision with a FAILED slot (no stale PENDING) reclaims it", async () => {
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
  expect(await claimCelebrationSend(1, BIRTHDAY_ACTION, "2026-06-15")).toBe(true)
  expect(updateMany).toHaveBeenCalledTimes(2)
  expect(updateMany.mock.calls[1][0].where.status).toBe("FAILED")
  expect(updateMany.mock.calls[1][0].data).toEqual({ status: "PENDING" })
})

test("a collision that matches no retryable slot loses the claim", async () => {
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValue({ count: 0 })
  expect(await claimCelebrationSend(1, BIRTHDAY_ACTION, "2026-06-15")).toBe(false)
})

test("a non-P2002 error propagates", async () => {
  create.mockRejectedValueOnce(new Error("db down"))
  await expect(claimCelebrationSend(1, BIRTHDAY_ACTION, "2026-06-15")).rejects.toThrow("db down")
  expect(updateMany).not.toHaveBeenCalled()
})

test("AUD-5-48: occasionSendDate is the occasion's own Sydney day", () => {
  const today = new Date("2026-06-15T00:00:00.000Z")
  expect(occasionSendDate(0, today)).toBe("2026-06-15")
  expect(occasionSendDate(7, today)).toBe("2026-06-22")
  expect(occasionSendDate(30, today)).toBe("2026-07-15")
})

describe("daysUntilNextOccurrence", () => {
  const today = new Date("2026-06-01T00:00:00.000Z")
  it("counts to this year's occurrence, or next year's once passed", () => {
    expect(daysUntilNextOccurrence(new Date("1990-06-01T00:00:00.000Z"), today)).toBe(0)
    expect(daysUntilNextOccurrence(new Date("1990-06-04T00:00:00.000Z"), today)).toBe(3)
    expect(daysUntilNextOccurrence(new Date("1990-05-31T00:00:00.000Z"), today)).toBe(364)
  })
})
