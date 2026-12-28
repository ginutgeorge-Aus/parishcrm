import {
  resolveStatusFilter,
  statusWhereClause,
  isBeforeOpeningBalance,
  hasPeriodAnchor,
  computeBookBalance,
  shouldShowRunningBalance,
  computeOutstandingAdjustment,
} from "@/lib/reports/reconciliationWorkingCalcs"

describe("computeOutstandingAdjustment", () => {
  it("balances mid-month when outstanding items explain the gap", () => {
    // book 1000.00; bank shows 900.00 because a 150.00 deposit and a 50.00 payment are unpresented
    expect(
      computeOutstandingAdjustment({
        bookCents: 100000,
        statementClosingCents: 90000,
        outstandingDepositsCents: 15000,
        outstandingPaymentsCents: 5000,
      })
    ).toEqual({ adjustedCents: 100000, differenceCents: 0 })
  })

  it("reports the remaining difference when items do not explain the gap", () => {
    expect(
      computeOutstandingAdjustment({
        bookCents: 100000,
        statementClosingCents: 90000,
        outstandingDepositsCents: 5000,
        outstandingPaymentsCents: 0,
      })
    ).toEqual({ adjustedCents: 95000, differenceCents: 5000 })
  })

  it("returns nulls when there is no saved statement or no book balance", () => {
    expect(
      computeOutstandingAdjustment({
        bookCents: 100,
        statementClosingCents: null,
        outstandingDepositsCents: 0,
        outstandingPaymentsCents: 0,
      })
    ).toEqual({ adjustedCents: null, differenceCents: null })
    expect(
      computeOutstandingAdjustment({
        bookCents: null,
        statementClosingCents: 100,
        outstandingDepositsCents: 0,
        outstandingPaymentsCents: 0,
      })
    ).toEqual({ adjustedCents: null, differenceCents: null })
  })
})

test("resolveStatusFilter accepts all/pending/reconciled, defaults to pending", () => {
  expect(resolveStatusFilter("pending")).toBe("pending")
  expect(resolveStatusFilter("reconciled")).toBe("reconciled")
  expect(resolveStatusFilter("all")).toBe("all")
  expect(resolveStatusFilter("bogus")).toBe("pending")
  expect(resolveStatusFilter(undefined)).toBe("pending")
})

test("statusWhereClause maps filter to a reconciled where-clause", () => {
  expect(statusWhereClause("pending")).toEqual({ reconciled: false })
  expect(statusWhereClause("reconciled")).toEqual({ reconciled: true })
  expect(statusWhereClause("all")).toEqual({})
})

test("isBeforeOpeningBalance: true only when the window ends before the anchor", () => {
  const openingBalance = { asOfDate: new Date("2024-06-01T00:00:00Z") }
  expect(isBeforeOpeningBalance(openingBalance, new Date("2024-05-01"))).toBe(true)
  expect(isBeforeOpeningBalance(openingBalance, new Date("2024-07-01"))).toBe(false)
  expect(isBeforeOpeningBalance(null, new Date("2024-07-01"))).toBe(false)
})

test("hasPeriodAnchor requires an opening balance that isn't before the window", () => {
  expect(hasPeriodAnchor({ asOfDate: new Date() }, false)).toBe(true)
  expect(hasPeriodAnchor({ asOfDate: new Date() }, true)).toBe(false)
  expect(hasPeriodAnchor(null, false)).toBe(false)
})

describe("computeBookBalance", () => {
  test("null without an opening balance or anchor", () => {
    expect(computeBookBalance(null, true, 100, 0)).toBeNull()
    expect(computeBookBalance({ amount: 100 }, false, 100, 0)).toBeNull()
  })

  test("opening + income - expense, in dollars", () => {
    expect(computeBookBalance({ amount: 100 }, true, 50, 20)).toBeCloseTo(130)
  })
})

test("shouldShowRunningBalance requires an anchor, unfiltered status, and window on/after it", () => {
  const openingBalance = { asOfDate: new Date("2024-01-01T00:00:00Z") }
  expect(shouldShowRunningBalance(openingBalance, "all", new Date("2024-02-01"))).toBe(true)
  expect(shouldShowRunningBalance(openingBalance, "pending", new Date("2024-02-01"))).toBe(false)
  expect(shouldShowRunningBalance(openingBalance, "all", new Date("2023-12-01"))).toBe(false)
  expect(shouldShowRunningBalance(null, "all", new Date("2024-02-01"))).toBe(false)
})
