import { greetingEligible, greetingReason } from "../greetingStatus"

const ok = { hasEmail: true, emailConsent: true }

describe("greetingReason", () => {
  it.each([
    [ok, true, "Sent"],
    [{ ...ok, noGreetings: true }, false, "No greetings"],
    [{ ...ok, hasEmail: false }, false, "No email"],
    [{ ...ok, emailConsent: false }, false, "No consent"],
    [ok, false, "Ready"],
  ])("%j sent=%s -> %s", (row, sent, label) => {
    expect(greetingReason(row, sent)).toBe(label)
  })

  it("sent wins over no-greetings", () => {
    expect(greetingReason({ ...ok, noGreetings: true }, true)).toBe("Sent")
  })
})

describe("greetingEligible", () => {
  it("true only when Ready", () => {
    expect(greetingEligible(ok, false)).toBe(true)
    expect(greetingEligible({ ...ok, noGreetings: true }, false)).toBe(false)
    expect(greetingEligible(ok, true)).toBe(false)
  })
})
