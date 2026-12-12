/** @jest-environment node */
jest.mock("server-only", () => ({}))

import { issueNoncedFormToken, issueFormToken, verifyFormToken, formTokenNonce } from "@/lib/formToken"

const NOW = 1_700_000_000_000
const LATER = NOW + 10_000

beforeAll(() => {
  process.env.AUTH_SECRET = "test-secret-test-secret-test-secret-1234"
})

describe("nonced form token", () => {
  it("verifies, carries a nonce, and is unique per issue", () => {
    const a = issueNoncedFormToken(NOW, "event:x")
    const b = issueNoncedFormToken(NOW, "event:x")
    expect(verifyFormToken(a, LATER, "event:x", { requireNonce: true })).toBe("ok")
    expect(formTokenNonce(a)).toBeTruthy()
    expect(formTokenNonce(a)).not.toBe(formTokenNonce(b))
  })

  it("rejects a different scope", () => {
    const t = issueNoncedFormToken(NOW, "event:x")
    expect(verifyFormToken(t, LATER, "event:y", { requireNonce: true })).toBe("bad")
  })

  it("rejects a swapped nonce", () => {
    const [ts, , sig] = issueNoncedFormToken(NOW, "event:x").split(".")
    expect(verifyFormToken(`${ts}.forged.${sig}`, LATER, "event:x")).toBe("bad")
  })

  it("rejects a stripped nonce (legacy shape) when a nonce is required", () => {
    const legacy = issueFormToken(NOW, "event:x")
    expect(verifyFormToken(legacy, LATER, "event:x")).toBe("ok")
    expect(verifyFormToken(legacy, LATER, "event:x", { requireNonce: true })).toBe("bad")
    expect(formTokenNonce(legacy)).toBeNull()
  })

  it("still enforces fill time and age", () => {
    const t = issueNoncedFormToken(NOW, "event:x")
    expect(verifyFormToken(t, NOW + 100, "event:x")).toBe("tooFast")
    expect(verifyFormToken(t, NOW + 3 * 60 * 60 * 1000, "event:x")).toBe("expired")
  })
})
