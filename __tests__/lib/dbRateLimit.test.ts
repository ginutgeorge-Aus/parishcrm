/** @jest-environment node */
import { prisma } from "@/lib/prisma"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimit: {
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
      updateManyAndReturn: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}))

const mockDelete = prisma.rateLimit.deleteMany as jest.Mock
const mockUpdate = prisma.rateLimit.updateMany as jest.Mock
const mockCreate = prisma.rateLimit.create as jest.Mock
const mockFind = prisma.rateLimit.findUnique as jest.Mock
const mockRet = prisma.rateLimit.updateManyAndReturn as jest.Mock
const W = new Date(70_000)
const hit = () => [{ resetAt: W }]

beforeEach(() => {
  jest.clearAllMocks()
  mockDelete.mockResolvedValue({ count: 0 })
  mockRet.mockResolvedValue([])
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
    mockRet.mockResolvedValue(hit())
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(70_000) })
  })

  it("returns now + windowMs for a freshly created window", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockResolvedValue({})
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(11_000) })
  })

  it("returns a null window when denied", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: false, windowResetAt: null })
  })

  it("returns the winner's window when the create collided but the retried increment counted", async () => {
    mockRet.mockResolvedValueOnce([]).mockResolvedValueOnce(hit())
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(70_000) })
  })
})

describe("dbRateLimitCharge window identity is atomic with the increment", () => {
  it("takes the window from the incrementing statement itself, never a follow-up read", async () => {
    // A follow-up findUnique could see a replacement window opened in between;
    // the RETURNING value is always the row that was actually incremented.
    mockRet.mockResolvedValue([{ resetAt: new Date(99_000) }])
    mockFind.mockResolvedValue({ resetAt: new Date(123_000) })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(99_000) })
    expect(mockFind).not.toHaveBeenCalled()
  })

  it("uses the same atomic read on the collided-create retry path", async () => {
    mockRet.mockResolvedValueOnce([]).mockResolvedValueOnce([{ resetAt: new Date(88_000) }])
    mockCreate.mockRejectedValue({ code: "P2002" })
    mockFind.mockResolvedValue({ resetAt: new Date(123_000) })
    expect(await dbRateLimitCharge("k", 5, 1000, 10_000)).toEqual({ allowed: true, windowResetAt: new Date(88_000) })
    expect(mockFind).not.toHaveBeenCalled()
  })
})

describe("dbRateLimit", () => {
  it("allows when an active under-limit row is incremented", async () => {
    mockRet.mockResolvedValue(hit())
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("allows by creating a fresh row when none exists", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockResolvedValue({})
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: "k", count: 1 }),
    })
  })

  it("denies when increment misses and the row already exists (at limit)", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockRejectedValue(Object.assign(new Error("unique constraint"), { code: "P2002" }))
    expect(await dbRateLimit("k", 5, 1000)).toBe(false)
  })

  it("admits the loser of a concurrent window-open: create collides, retried increment succeeds", async () => {
    mockRet.mockResolvedValueOnce([]).mockResolvedValueOnce(hit())
    mockCreate.mockRejectedValue(Object.assign(new Error("unique constraint"), { code: "P2002" }))
    expect(await dbRateLimit("k", 5, 1000)).toBe(true)
    expect(mockRet).toHaveBeenCalledTimes(2)
  })

  it("rethrows a non-unique create failure instead of masking it as a denial", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockRejectedValue(new Error("connection lost"))
    await expect(dbRateLimit("k", 5, 1000)).rejects.toThrow("connection lost")
  })

  it("always clears this key's own expired row before deciding", async () => {
    mockRet.mockResolvedValue(hit())
    await dbRateLimit("k", 5, 1000, 10_000)
    expect(mockDelete).toHaveBeenCalledWith({
      where: { key: "k", resetAt: { lte: new Date(10_000) } },
    })
  })

  it("prunes a row whose window ends exactly at now — lte, not lt", async () => {
    // resetAt === now means the window has expired; a `lt` prune would leave it,
    // then updateMany (gt now) misses and create collides → the key wedges.
    mockRet.mockResolvedValue([])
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
      mockRet.mockResolvedValue(hit())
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
      mockRet.mockResolvedValue(hit())
      await dbRateLimit("k", 5, 1000, 10_000)
      expect(mockDelete).toHaveBeenCalledWith({
        where: { resetAt: { lte: new Date(10_000) } },
      })
    } finally {
      rnd.mockRestore()
    }
  })

  it("increments only an active, under-limit row for the key", async () => {
    mockRet.mockResolvedValue(hit())
    await dbRateLimit("k", 5, 1000, 10_000)
    expect(mockRet).toHaveBeenCalledWith({
      where: { key: "k", resetAt: { gt: new Date(10_000) }, count: { lt: 5 } },
      data: { count: { increment: 1 } },
      select: { resetAt: true },
    })
  })
})

describe("dbRateLimit fresh-window race", () => {
  it("counts a request whose create collided with a simultaneous window opener", async () => {
    mockRet.mockResolvedValueOnce([]).mockResolvedValueOnce(hit())
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimit("k", 10, 60_000, 1_000)).toBe(true)
  })

  it("still denies when the collided window is at its limit", async () => {
    mockRet.mockResolvedValue([])
    mockCreate.mockRejectedValue({ code: "P2002" })
    expect(await dbRateLimit("k", 10, 60_000, 1_000)).toBe(false)
  })
})
