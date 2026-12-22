jest.mock("server-only", () => ({}))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn() }))

import { rateLimit } from "@/lib/rateLimit"
import { dbRateLimit } from "@/lib/dbRateLimit"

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

  it("surfaces a database failure instead of masking it as a denial", async () => {
    dbMock.mockRejectedValue(new Error("db down"))
    await expect(rateLimit("user:1", 1, 60_000)).rejects.toThrow("db down")
  })
})
