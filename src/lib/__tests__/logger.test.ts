/** @jest-environment node */
jest.mock("@/lib/errorCapture", () => ({
  captureError: jest.fn(),
  scrubContact: jest.requireActual("@/lib/errorCapture").scrubContact,
}))

import { Prisma } from "@/lib/generated/prisma/client"
import { logger } from "@/lib/logger"
import { captureError } from "@/lib/errorCapture"

describe("logger scrubbing", () => {
  afterEach(() => jest.restoreAllMocks())

  it("scrubs emails in the error field", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("send failed", { error: "550 rejected someone@example.com", id: "x1" })
    const line = JSON.parse(spy.mock.calls[0][0] as string)
    expect(line.error).toContain("[email]")
    expect(line.error).not.toContain("someone@example.com")
    expect(line.id).toBe("x1")
  })

  it("scrubs emails in the message", () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {})
    logger.info("mail to someone@example.com failed")
    const line = JSON.parse(log.mock.calls[0][0] as string)
    expect(line.message).not.toContain("someone@example.com")
  })

  it("leaves non-string error fields alone", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", { error: 42 })
    expect(JSON.parse(spy.mock.calls[0][0] as string).error).toBe(42)
  })

  it("scrubs emails and phones in any string field, nested objects, arrays and Error values", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", {
      to: "a@example.com",
      detail: { phone: "0412 345 678", list: ["b@example.com", 7] },
      cause: new Error("550 c@example.com"),
    })
    const raw = spy.mock.calls[0][0] as string
    expect(raw).not.toMatch(/@example\.com|0412/)
    const line = JSON.parse(raw)
    expect(line.to).toBe("[email]")
    expect(line.detail.list[1]).toBe(7)
    expect(line.cause).toContain("[email]")
  })

  it("logs Date as ISO and Prisma Decimal as its string, not {}", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", { at: new Date("2026-01-02T03:04:05.000Z"), amount: new Prisma.Decimal("12.50"), nested: { d: new Date("2026-01-02T00:00:00Z") } })
    const line = JSON.parse(spy.mock.calls[0][0] as string)
    expect(line.at).toBe("2026-01-02T03:04:05.000Z")
    expect(line.amount).toBe("12.5")
    expect(line.nested.d).toBe("2026-01-02T00:00:00.000Z")
  })

  it("non-plain objects with toJSON serialise via it; class instances without it have their fields scrubbed", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    class Money { toJSON() { return "9.99" } }
    class Box { constructor(public n = 3, public email = "a@example.com") {} }
    logger.warn("x", { m: new Money(), b: new Box(), bad: new Date("nope") })
    const line = JSON.parse(spy.mock.calls[0][0] as string)
    expect(line.m).toBe("9.99")
    expect(line.b).toEqual({ n: 3, email: "[email]" })
    expect(line.bad).toBeNull()
  })

  it("caps depth for a toJSON that returns itself instead of overflowing the stack", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    class SelfJSON { n = 3; toJSON() { return this } }
    expect(() => logger.warn("x", { v: new SelfJSON() })).not.toThrow()
    expect(JSON.parse(spy.mock.calls[0][0] as string).v).toBe("[truncated]")
  })

  it("keeps distinct entries when scrubbed keys collide", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", { "a@example.com": 1, "b@example.com": 2, nested: { "c@example.com": "x", "d@example.com": "y" } })
    const line = JSON.parse(spy.mock.calls[0][0] as string)
    expect(line["[email]"]).toBe(1)
    expect(line["[email]#2"]).toBe(2)
    expect(line.nested).toEqual({ "[email]": "x", "[email]#2": "y" })
  })

  it("keeps a __proto__ key as data instead of invoking the prototype setter", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", JSON.parse('{"__proto__": {"k": "v"}, "ok": 1}'))
    const raw = spy.mock.calls[0][0] as string
    expect(raw).toContain('"__proto__":{"k":"v"}')
    expect(JSON.parse(raw).ok).toBe(1)
  })

  it("scrubs a phone number value", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("call 0412 345 678", { phone: "0412345678", nested: { p: "+61 412 345 678" } })
    const raw = spy.mock.calls[0][0] as string
    expect(raw).not.toMatch(/345/)
    expect(JSON.parse(raw).phone).toBe("[phone]")
  })

  it("scrubs sensitive object keys, top-level and nested", () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {})
    logger.warn("x", { "a@example.com": 1, byUser: { "b@example.com": 2 } })
    const raw = spy.mock.calls[0][0] as string
    expect(raw).not.toMatch(/@example\.com/)
    const line = JSON.parse(raw)
    expect(line["[email]"]).toBe(1)
    expect(line.byUser["[email]"]).toBe(2)
  })

  it("error level: route is scrubbed before captureError", () => {
    jest.spyOn(console, "error").mockImplementation(() => {})
    logger.error("boom", { route: "/u/a@example.com/x" })
    expect(captureError).toHaveBeenCalledWith(expect.objectContaining({ route: "[email]" }))
    expect(JSON.stringify((captureError as jest.Mock).mock.calls.at(-1))).not.toContain("example.com")
  })
})
