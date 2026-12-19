/** @jest-environment node */
import { issuePayToken, verifyPayToken, PAY_TOKEN_TTL_MS } from "@/lib/sundaySchoolPayToken"

const NOW = 1_800_000_000_000

describe("sundaySchoolPayToken", () => {
  it("round-trips the registration id", () => {
    expect(verifyPayToken(issuePayToken(41, NOW), NOW + 1000)).toBe(41)
  })

  it("rejects an expired token", () => {
    const t = issuePayToken(41, NOW)
    expect(verifyPayToken(t, NOW + PAY_TOKEN_TTL_MS - 1)).toBe(41)
    expect(verifyPayToken(t, NOW + PAY_TOKEN_TTL_MS)).toBeNull()
  })

  it("rejects a token whose id was swapped (signature no longer matches)", () => {
    const [, sig] = issuePayToken(41, NOW).split(".")
    const [forgedBody] = issuePayToken(42, NOW).split(".")
    expect(verifyPayToken(`${forgedBody}.${sig}`, NOW)).toBeNull()
  })

  it("rejects a token signed with another secret", () => {
    const t = issuePayToken(41, NOW)
    const prev = process.env.AUTH_SECRET
    process.env.AUTH_SECRET = "a-different-secret"
    try {
      expect(verifyPayToken(t, NOW)).toBeNull()
    } finally {
      process.env.AUTH_SECRET = prev
    }
  })

  it.each([undefined, null, 5, {}, "", "abc", "a.b", "SS-41", "x".repeat(300)])("rejects junk %p", (junk) => {
    expect(verifyPayToken(junk, NOW)).toBeNull()
  })

  it("fails closed when no secret is configured", () => {
    const t = issuePayToken(41, NOW)
    const prev = { a: process.env.AUTH_SECRET, n: process.env.NEXTAUTH_SECRET }
    delete process.env.AUTH_SECRET
    delete process.env.NEXTAUTH_SECRET
    try {
      expect(verifyPayToken(t, NOW)).toBeNull()
    } finally {
      process.env.AUTH_SECRET = prev.a
      if (prev.n !== undefined) process.env.NEXTAUTH_SECRET = prev.n
    }
  })
})
