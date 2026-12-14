import { checkStatementBalances, parseStatementBalances } from "@/lib/bankStatementBalances"

describe("parseStatementBalances", () => {
  it("accepts signed dollar strings, nulls the rest", () => {
    expect(parseStatementBalances({ opening: "100.00", closing: "-5.50" })).toEqual({ opening: "100.00", closing: "-5.50" })
    expect(parseStatementBalances({ opening: "x", closing: "7.00" })).toEqual({ opening: null, closing: "7.00" })
  })
  it("returns null for junk or nothing usable", () => {
    expect(parseStatementBalances(null)).toBeNull()
    expect(parseStatementBalances("a")).toBeNull()
    expect(parseStatementBalances({ opening: null, closing: null })).toBeNull()
  })
})

describe("checkStatementBalances", () => {
  const rows = [
    { type: "INCOME" as const, amount: "60.00" },
    { type: "EXPENSE" as const, amount: "6000.00" },
  ]
  it("reconciles when opening + in - out = closing", () => {
    const c = checkStatementBalances(rows, { opening: "10000.00", closing: "4060.00" })
    expect(c).toMatchObject({ inCents: 6000, outCents: 600000, reconciles: true })
  })
  it("flags a gap", () => {
    expect(checkStatementBalances(rows, { opening: "10000.00", closing: "5000.00" }).reconciles).toBe(false)
  })
  it("is unknown when a balance is missing", () => {
    expect(checkStatementBalances(rows, { opening: null, closing: "5000.00" }).reconciles).toBeNull()
  })
})
