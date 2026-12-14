/** @jest-environment node */
jest.mock("@/lib/errorCapture", () => ({
  captureError: jest.fn(),
  scrubContact: jest.requireActual("@/lib/errorCapture").scrubContact,
}))

import { logger } from "@/lib/logger"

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
})
