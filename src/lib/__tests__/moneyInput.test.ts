import { cleanMoneyInput, isPartialMoney, parseMoneyInput } from "@/lib/moneyInput"

describe("cleanMoneyInput", () => {
  it.each([
    ["1,234.50", "1234.50"],
    ["$1,234", "1234"],
    [" 12 345.6 ", "12345.6"],
    ["abc", "abc"],
    ["1,00", "1,00"],
    ["12,50", "12,50"],
    ["1,234,567.8", "1234567.8"],
  ])("%p -> %p", (raw, out) => expect(cleanMoneyInput(raw)).toBe(out))
})

describe("isPartialMoney", () => {
  it.each(["", "1", "12.", ".5", "12.50"])("accepts %p", (v) => expect(isPartialMoney(v)).toBe(true))
  it.each(["1.234", "1.2.3", "-5", "abc", "1e3"])("rejects %p", (v) => expect(isPartialMoney(v)).toBe(false))
})

describe("parseMoneyInput", () => {
  it.each([
    ["1,234.5", "1234.50", 123450],
    ["$1,000", "1000.00", 100000],
    ["0.05", "0.05", 5],
    [".5", "0.50", 50],
    ["12.", "12.00", 1200],
    ["  7 ", "7.00", 700],
  ])("parses %p", (raw, normalized, cents) => {
    expect(parseMoneyInput(raw)).toEqual({ ok: true, normalized, cents })
  })

  it.each(["", "   ", ".", "abc", "1.234", "-5", "1.2.3", "12abc"])("rejects %p", (raw) => {
    const r = parseMoneyInput(raw)
    expect(r.ok).toBe(false)
    expect(r.cents).toBeNull()
  })

  it("keeps the cleaned text on a bad value so the server still rejects it", () => {
    expect(parseMoneyInput("1,2x").normalized).toBe("1,2x")
  })
})
