jest.mock("server-only", () => ({}))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn() }))

import { rateLimit } from "@/lib/rateLimit"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { rateLimit as memoryRateLimit, __resetRateLimit } from "@/test-utils/memoryRateLimit"

// The in-memory stand-in other suites mock `@/lib/rateLimit` with must behave like a real fixed-window limiter.
describe("memoryRateLimit test helper", () => {
  beforeEach(() => __resetRateLimit())

  it("allows requests up to the limit within the window", async () => {
    const t = 1_000_000
    expect(await memoryRateLimit("user:1", 3, 60_000, t)).toBe(true)
    expect(await memoryRateLimit("user:1", 3, 60_000, t)).toBe(true)
    expect(await memoryRateLimit("user:1", 3, 60_000, t)).toBe(true)
  })

  it("blocks the request that exceeds the limit", async () => {
    const t = 1_000_000
    await memoryRateLimit("user:1", 2, 60_000, t)
    await memoryRateLimit("user:1", 2, 60_000, t)
    expect(await memoryRateLimit("user:1", 2, 60_000, t)).toBe(false)
    expect(await memoryRateLimit("user:1", 2, 60_000, t + 1)).toBe(false)
  })

  it("resets after the window elapses", async () => {
    const t = 1_000_000
    await memoryRateLimit("user:1", 1, 60_000, t)
    expect(await memoryRateLimit("user:1", 1, 60_000, t)).toBe(false)
    expect(await memoryRateLimit("user:1", 1, 60_000, t + 59_999)).toBe(false)
    expect(await memoryRateLimit("user:1", 1, 60_000, t + 60_000)).toBe(true)
  })

  it("tracks keys independently", async () => {
    const t = 1_000_000
    await memoryRateLimit("user:1", 1, 60_000, t)
    expect(await memoryRateLimit("user:1", 1, 60_000, t)).toBe(false)
    expect(await memoryRateLimit("user:2", 1, 60_000, t)).toBe(true)
  })

  it("__resetRateLimit clears every bucket", async () => {
    const t = 1_000_000
    await memoryRateLimit("user:1", 1, 60_000, t)
    expect(await memoryRateLimit("user:1", 1, 60_000, t)).toBe(false)
    __resetRateLimit()
    expect(await memoryRateLimit("user:1", 1, 60_000, t)).toBe(true)
  })
})

const dbMock = dbRateLimit as jest.Mock

describe("rateLimit (database-backed)", () => {
  beforeEach(() => dbMock.mockReset())

  it("delegates to the Postgres limiter with the caller's key, limit, window and clock", async () => {
    dbMock.mockResolvedValue(true)
    await expect(rateLimit("user:1", 3, 60_000, 1_000_000)).resolves.toBe(true)
    expect(dbMock).toHaveBeenCalledWith("user:1", 3, 60_000, 1_000_000)
  })

  it("defaults the clock to the current time", async () => {
    dbMock.mockResolvedValue(true)
    await rateLimit("user:1", 3, 60_000)
    expect(dbMock).toHaveBeenCalledWith("user:1", 3, 60_000, expect.any(Number))
  })

  it("returns false when the shared limiter denies", async () => {
    dbMock.mockResolvedValue(false)
    await expect(rateLimit("user:1", 1, 60_000)).resolves.toBe(false)
  })

  it("fails closed (denies) when the limiter store errors, instead of throwing", async () => {
    dbMock.mockRejectedValue(new Error("db down"))
    await expect(rateLimit("user:1", 1, 60_000)).resolves.toBe(false)
  })
})
