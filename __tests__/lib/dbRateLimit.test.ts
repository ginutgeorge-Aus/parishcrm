/** @jest-environment node */
import { prisma } from "@/lib/prisma"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimit: {
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}))

const mockDelete = prisma.rateLimit.deleteMany as jest.Mock
const mockUpdate = prisma.rateLimit.updateMany as jest.Mock
const mockCreate = prisma.rateLimit.create as jest.Mock
const mockFind = prisma.rateLimit.findUnique as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockDelete.mockResolvedValue({ count: 0 })
  mockFind.mockResolvedValue({ resetAt: new Date(70_000) })
})

describe("dbRateLimitRefund", () => {
  it("decrements only the window it was charged in (resetAt match), non-zero", async () => {
    mockUpdate.mockResolvedValue({ count: 1 })
    const w = new Date(70_000)
    await dbRateLimitRefund("k", w)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { key: "k", resetAt: w, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    })
  })

  it("is a no-op when the charge had no window identity", async () => {
    await dbRateLimitRefund("k", null)
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe("dbRateLimitCharge", () => {
  it("returns the existing window's resetAt after incrementing it", async () => {
    mockUpdate.mockResolvedValue({ count: 1 })
    mockFind.mockResolvedValue({ resetAt: new Date(70_000) })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(70_000) })
  })

  it("returns now + windowMs for a freshly created window", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockResolvedValue({})
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(11_000) })
  })

  it("returns a null window when denied", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: false, windowResetAt: null })
  })

  it("returns the winner's window when the create collided but the retried increment counted", async () => {
    mockUpdate.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(70_000) })
  })
})

describe("dbRateLimit", () => {
  it("allows when an active under-limit row is incremented", async () => {
    mockUpdate.mockResolvedValue({ count: 1 })
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("allows by creating a fresh row when none exists", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockResolvedValue({})
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: "k", count: 1 }),
    })
  })

  it("denies when increment misses and the row already exists (at limit)", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockRejectedValue(Object.assign(new Error("unique constraint"), { code: "P2002" }))
    expect(await dbRateLimit("k", 5, 1000)).toBe(false)
  })

  it("admits the loser of a concurrent window-open: create collides, retried increment succeeds", async () => {
    mockUpdate.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
    mockCreate.mockRejectedValue(Object.assign(new Error("unique constraint"), { code: "P2002" }))
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockUpdate).toHaveBeenCalledTimes(2)
  })

  it("rethrows a non-unique create failure instead of masking it as a denial", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockRejectedValue(new Error("connection lost"))
    await expect(dbRateLimit("k", 5, 1000)).rejects.toThrow("connection lost")
  })

  it("always clears this key's own expired row before deciding", async () => {
    mockUpdate.mockResolvedValue({ count: 1 })
    await dbRateLimit("k", 5, 1000, 10_000)
    expect(mockDelete).toHaveBeenCalledWith({
      where: { key: "k", resetAt: { lte: new Date(10_000) } },
    })
  })

  it("prunes a row whose window ends exactly at now — lte, not lt", async () => {
    // resetAt === now means the window has expired; a `lt` prune would leave it,
    // then updateMany (gt now) misses and create collides → the key wedges.
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockResolvedValue({})
    await dbRateLimit("k", 5, 1000, 10_000)
    expect(mockDelete).toHaveBeenCalledWith({
      where: { key: "k", resetAt: { lte: new Date(10_000) } },
    })
  })

  it("does NOT run a full-table prune on every call — only the per-key delete", async () => {
    // Math.random pinned below the 2% prune threshold so the global prune is skipped.
    const rnd = jest.spyOn(Math, "random").mockReturnValue(0.99)
    try {
      mockUpdate.mockResolvedValue({ count: 1 })
      await dbRateLimit("k", 5, 1000, 10_000)
      // Only the scoped per-key delete fires; no unscoped { resetAt } full-table DELETE.
      expect(mockDelete).toHaveBeenCalledTimes(1)
      expect(mockDelete).not.toHaveBeenCalledWith({
        where: { resetAt: { lte: new Date(10_000) } },
      })
    } finally {
      rnd.mockRestore()
    }
  })

  it("opportunistically prunes all expired rows when the dice roll hits", async () => {
    const rnd = jest.spyOn(Math, "random").mockReturnValue(0)
    try {
      mockUpdate.mockResolvedValue({ count: 1 })
      await dbRateLimit("k", 5, 1000, 10_000)
      expect(mockDelete).toHaveBeenCalledWith({
        where: { resetAt: { lte: new Date(10_000) } },
      })
    } finally {
      rnd.mockRestore()
    }
  })

  it("increments only an active, under-limit row for the key", async () => {
    mockUpdate.mockResolvedValue({ count: 1 })
    await dbRateLimit("k", 5, 1000, 10_000)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { key: "k", resetAt: { gt: new Date(10_000) }, count: { lt: 5 } },
      data: { count: { increment: 1 } },
    })
  })
})

describe("dbRateLimit fresh-window race", () => {
  it("counts a request whose create collided with a simultaneous window opener", async () => {
    mockUpdate.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimit("k", 10, 60_000, 1_000)).toBe(true)
  })

  it("still denies when the collided window is at its limit", async () => {
    mockUpdate.mockResolvedValue({ count: 0 })
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimit("k", 10, 60_000, 1_000)).toBe(false)
  })
})
