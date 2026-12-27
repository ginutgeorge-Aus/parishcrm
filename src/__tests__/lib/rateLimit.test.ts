import { rateLimit, rateLimitRefund, __resetRateLimit } from "@/lib/rateLimit"

describe("rateLimit", () => {
  beforeEach(() => __resetRateLimit())

  it("allows requests up to the limit within the window", () => {
    const t = 1_000_000
    expect(rateLimit("user:1", 3, 60_000, t)).toBe(true)
    expect(rateLimit("user:1", 3, 60_000, t)).toBe(true)
    expect(rateLimit("user:1", 3, 60_000, t)).toBe(true)
  })

  it("blocks the request that exceeds the limit", () => {
    const t = 1_000_000
    rateLimit("user:1", 2, 60_000, t)
    rateLimit("user:1", 2, 60_000, t)
    expect(rateLimit("user:1", 2, 60_000, t)).toBe(false)
  })

  it("resets after the window elapses", () => {
    const t = 1_000_000
    rateLimit("user:1", 1, 60_000, t)
    expect(rateLimit("user:1", 1, 60_000, t)).toBe(false)
    expect(rateLimit("user:1", 1, 60_000, t + 60_001)).toBe(true)
  })

  it("tracks keys independently", () => {
    const t = 1_000_000
    rateLimit("user:1", 1, 60_000, t)
    expect(rateLimit("user:1", 1, 60_000, t)).toBe(false)
    expect(rateLimit("user:2", 1, 60_000, t)).toBe(true)
  })

  describe("rateLimitRefund", () => {
    it("gives back one slot so a denied request does not burn quota", () => {
      const t = 1_000_000
      rateLimit("user:r", 1, 60_000, t)
      expect(rateLimit("user:r", 1, 60_000, t)).toBe(false)
      rateLimitRefund("user:r", t)
      expect(rateLimit("user:r", 1, 60_000, t)).toBe(true)
    })

    it("never takes the count below zero and ignores unknown keys", () => {
      const t = 1_000_000
      rateLimitRefund("user:none", t)
      rateLimit("user:z", 2, 60_000, t)
      rateLimitRefund("user:z", t)
      rateLimitRefund("user:z", t)
      expect(rateLimit("user:z", 1, 60_000, t)).toBe(true)
      expect(rateLimit("user:z", 1, 60_000, t)).toBe(false)
    })

    it("does not decrement a newer window when the charge was in an expired one", () => {
      const t = 1_000_000
      rateLimit("user:e", 2, 60_000, t) // window A, count 1
      // window A expires; two charges open window B (count 2, at limit)
      expect(rateLimit("user:e", 2, 60_000, t + 70_000)).toBe(true)
      expect(rateLimit("user:e", 2, 60_000, t + 70_001)).toBe(true)
      // refund of the window-A charge must not give window B a slot back
      rateLimitRefund("user:e", t)
      expect(rateLimit("user:e", 2, 60_000, t + 70_002)).toBe(false)
    })

    it("still refunds a charge made in the current window", () => {
      const t = 1_000_000
      rateLimit("user:c", 1, 60_000, t)
      rateLimitRefund("user:c", t + 5)
      expect(rateLimit("user:c", 1, 60_000, t + 10)).toBe(true)
    })
  })
})
