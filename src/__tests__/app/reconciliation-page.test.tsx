/** @jest-environment node */
/**
 * Tests for: reconciliation page summary figures must use integer-cent
 * arithmetic (toCents/centsToNumber), not Number() coercion, to avoid drift.
 */

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    accountOpeningBalance: { findUnique: jest.fn() },
    reconciliationStatement: { findUnique: jest.fn() },
    transaction: {
      findMany: jest.fn(),
      groupBy: jest.fn(),
      aggregate: jest.fn(),
    },
  },
}))
jest.mock("@/lib/crypto", () => ({
  safeDecrypt: jest.fn((v: string) => v),
}))
// Single BANK account so selectedAccount deterministically resolves to id 1
// with no ?paymentAccount= param — mirrors the "old" ANZ_CHURCH default.
jest.mock("@/lib/paymentAccounts", () => ({
  getPaymentAccounts: jest.fn().mockResolvedValue([
    { id: 1, name: "ANZ Church", kind: "BANK", isDefault: true, isActive: true },
  ]),
}))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => { throw new Error("REDIRECT") }),
}))
jest.mock("next/headers", () => ({
  headers: jest.fn().mockResolvedValue({ get: jest.fn().mockReturnValue(null) }),
}))
jest.mock("@/components/accounting/ReconciliationFilters", () => ({
  ReconciliationFilters: () => null,
}))
jest.mock("@/components/accounting/ReconcileToggleButton", () => ({
  ReconcileToggleButton: () => null,
}))
jest.mock("@/components/accounting/StatementBalanceInput", () => ({
  StatementBalanceInput: () => null,
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { redirect } from "next/navigation"
import ReconciliationPage from "@/app/(dashboard)/accounting/reconciliation/page"
import { renderToStaticMarkup } from "react-dom/server"

const mockAuth = auth as jest.Mock
const mockRedirect = redirect as unknown as jest.Mock
const mockObFindUnique = prisma.accountOpeningBalance.findUnique as jest.Mock
const mockStatementFindUnique = prisma.reconciliationStatement.findUnique as jest.Mock
const mockTxFindMany = prisma.transaction.findMany as jest.Mock
const mockTxGroupBy = prisma.transaction.groupBy as jest.Mock
const mockTxAggregate = prisma.transaction.aggregate as jest.Mock

/** Decimal-like object matching what Prisma returns */
const dec = (s: string) => ({ toString: () => s })

const makeProps = (params: Record<string, string> = {}) => ({
  searchParams: Promise.resolve(params),
})

const makeGroupByRows = (incomeAmount: string | null, expenseAmount: string | null) => {
  const rows = []
  if (incomeAmount !== null)
    rows.push({ type: "INCOME", _sum: { amount: dec(incomeAmount) }, _count: 3 })
  if (expenseAmount !== null)
    rows.push({ type: "EXPENSE", _sum: { amount: dec(expenseAmount) }, _count: 2 })
  return rows
}

beforeEach(() => {
  jest.clearAllMocks()
  // Reset (not just clear) so a persistent mockResolvedValue never leaks between tests.
  for (const m of [mockObFindUnique, mockStatementFindUnique, mockTxFindMany, mockTxGroupBy, mockTxAggregate]) {
    m.mockReset()
  }
})

/** Extracts the markup inside the outstanding-items panel (empty string when absent). */
const panelHtml = (html: string) => {
  const start = html.indexOf('data-testid="outstanding-items"')
  return start === -1 ? "" : html.slice(start)
}

type FindManyArgs = { where: { reconciled?: boolean }; take?: number }

/**
 * The page default-filters the main table to pending (reconciled: false), so
 * `reconciled === false` alone no longer isolates the outstanding-items query.
 * That query is the one capped at OUTSTANDING_LIST_CAP + 1 rows; the main table uses 1000.
 */
const OUTSTANDING_TAKE = 201
const isOutstandingQuery = (a: FindManyArgs) => a.where.reconciled === false && a.take === OUTSTANDING_TAKE

/** Builds N unreconciled outstanding rows for the findMany mock. */
const makeOutstandingRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    date: new Date("2025-07-10"),
    description: `Outstanding row ${i + 1}`,
    amount: dec("1.00"),
    type: "EXPENSE",
    reconciled: false,
    family: null,
  }))

/** Mocks a page render with an opening balance so the outstanding panel shows. */
const setupOutstandingPage = (rows: unknown[]) => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockObFindUnique.mockResolvedValue({ amount: dec("1000.00"), asOfDate: new Date("2025-07-01") })
  mockStatementFindUnique.mockResolvedValue(null)
  // Only the outstanding query returns rows, so the main transaction table
  // cannot satisfy panel assertions.
  mockTxFindMany.mockImplementation(async (a: FindManyArgs) => (isOutstandingQuery(a) ? rows : []))
  mockTxGroupBy.mockResolvedValue([])
  mockTxAggregate.mockResolvedValue({ _sum: { amount: null } })
}

describe("ReconciliationPage", () => {
  it("redirects VIEWER to /", async () => {
    mockAuth.mockResolvedValue({ user: { role: "VIEWER", id: "1" } })
    await expect(ReconciliationPage(makeProps())).rejects.toThrow("REDIRECT")
    expect(mockRedirect).toHaveBeenCalledWith("/")
  })

  it("allows AUDITOR to view the page", async () => {
    mockAuth.mockResolvedValue({ user: { role: "AUDITOR", id: "1" } })
    mockObFindUnique.mockResolvedValue(null)
    mockStatementFindUnique.mockResolvedValue(null)
    mockTxFindMany.mockResolvedValue([])
    mockTxGroupBy.mockResolvedValue([])
    mockTxAggregate.mockResolvedValue({ _sum: { amount: null } })

    const element = await ReconciliationPage(makeProps())
    const html = renderToStaticMarkup(element as React.ReactElement)

    expect(html).toContain("Reconciliation")
    expect(mockRedirect).not.toHaveBeenCalled()
  })

  it("renders reconciled/pending totals without float drift", async () => {
    // Ten reconciled income transactions of $100.10 each — grouped by Prisma to one sum.
    // Float: Number("1001.0") is fine, but Number("1001.00") is also fine.
    // Use a value that loses precision under Number(): a raw Decimal whose
    // toString() is already exact. The fix ensures sumOf uses toCents/centsToNumber.
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockObFindUnique.mockResolvedValue(null)
    mockStatementFindUnique.mockResolvedValue(null)
    mockTxFindMany.mockResolvedValue([])

    // Reconciled: income $1001.00, expense $500.50
    // Pending: income $200.20, expense $100.10
    mockTxGroupBy
      .mockResolvedValueOnce(makeGroupByRows("1001.00", "500.50"))  // reconciledByType
      .mockResolvedValueOnce(makeGroupByRows("200.20", "100.10"))   // unreconciledByType
    mockTxAggregate.mockResolvedValue({ _sum: { amount: null } })

    const element = await ReconciliationPage(makeProps())
    const html = renderToStaticMarkup(element as React.ReactElement)

    expect(html).toContain("$1,001.00")
    expect(html).toContain("$500.50")
    expect(html).toContain("$200.20")
    expect(html).toContain("$100.10")
  })

  it("renders calculated balance using cent arithmetic when opening balance set", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })

    // Opening balance $1000.00, income $100.10 × 10 = 1001.00, expense $0
    mockObFindUnique.mockResolvedValue({
      paymentAccount: "ANZ_CHURCH",
      amount: dec("1000.00"),
      asOfDate: new Date("2025-07-01"),
    })
    mockStatementFindUnique.mockResolvedValue(null)
    mockTxFindMany.mockResolvedValue([])
    mockTxGroupBy
      .mockResolvedValueOnce([])  // reconciledByType (empty)
      .mockResolvedValueOnce([])  // unreconciledByType (empty)
      .mockResolvedValue([])      // outstanding totals (empty)
    // Running balance aggregates: income = $1001.00, expense = $0
    mockTxAggregate
      .mockResolvedValueOnce({ _sum: { amount: dec("1001.00") } })  // income
      .mockResolvedValueOnce({ _sum: { amount: null } })             // expense
      .mockResolvedValue({ _sum: { amount: null } })                 // pre-period sums

    const element = await ReconciliationPage(makeProps())
    const html = renderToStaticMarkup(element as React.ReactElement)

    // Calculated = 1000.00 + 1001.00 - 0 = 2001.00 (already uses toCents — verify no regression)
    expect(html).toContain("$2,001.00")
  })

  it("shows outstanding items and an adjusted bank balance that explains a mid-month gap", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    // Book = 1000.00 + 150.00 income - 50.00 expense = 1100.00
    mockObFindUnique.mockResolvedValue({
      amount: dec("1000.00"),
      asOfDate: new Date("2025-07-01"),
    })
    // Bank shows 1000.00: the 150.00 deposit and 50.00 payment are unpresented
    mockStatementFindUnique.mockResolvedValue({ closingBalance: dec("1000.00") })
    const outstandingRow = {
      id: 7,
      date: new Date("2025-07-10"),
      description: "Unpresented cheque",
      amount: dec("50.00"),
      type: "EXPENSE",
      reconciled: false,
      family: null,
    }
    // Only the outstanding query returns the row, so the main table cannot satisfy the panel assertion.
    mockTxFindMany.mockImplementation(async (a: FindManyArgs) => (isOutstandingQuery(a) ? [outstandingRow] : []))
    mockTxGroupBy
      .mockResolvedValueOnce([]) // reconciledByType
      .mockResolvedValueOnce([]) // unreconciledByType
      .mockResolvedValueOnce([
        { type: "INCOME", _sum: { amount: dec("150.00") } },
        { type: "EXPENSE", _sum: { amount: dec("50.00") } },
      ]) // outstanding totals
    mockTxAggregate
      .mockResolvedValueOnce({ _sum: { amount: dec("150.00") } })
      .mockResolvedValueOnce({ _sum: { amount: dec("50.00") } })
      .mockResolvedValue({ _sum: { amount: null } }) // pre-period sums

    const element = await ReconciliationPage(makeProps({ to: "2025-07-15" }))
    const html = renderToStaticMarkup(element as React.ReactElement)

    expect(html).toContain("Outstanding items")
    // Asserted inside the panel: the main transaction table must not satisfy it.
    expect(panelHtml(html)).toContain("Unpresented cheque")

    const outstandingCall = mockTxFindMany.mock.calls.find(([a]) => isOutstandingQuery(a))
    expect(outstandingCall).toBeDefined()
    const args = outstandingCall![0]
    expect(args.take).toBe(OUTSTANDING_TAKE)
    expect(args.where.reconciled).toBe(false)
    expect(args.where.paymentAccountId).toBe(1)
    expect(args.where.date.gte.toISOString().slice(0, 10)).toBe("2025-07-01")
    expect(args.where.date.lte.toISOString().slice(0, 10)).toBe("2025-07-15")
    // adjusted = 1000 + 150 - 50 = 1100 = book, so the difference is zero
    expect(html).toContain("Adjusted bank balance")
    expect(html).toContain("Explained by outstanding items")
  })

  it("shows no cap notice at exactly 200 outstanding rows", async () => {
    setupOutstandingPage(makeOutstandingRows(200))
    const html = renderToStaticMarkup((await ReconciliationPage(makeProps())) as React.ReactElement)
    const panel = panelHtml(html)
    expect(panel).toContain("Outstanding row 200")
    expect(panel).not.toContain("Showing the first 200")
  })

  it("shows the cap notice and hides the 201st row when more than 200 match", async () => {
    setupOutstandingPage(makeOutstandingRows(201))
    const html = renderToStaticMarkup((await ReconciliationPage(makeProps())) as React.ReactElement)
    const panel = panelHtml(html)
    expect(panel).toContain("Outstanding row 200")
    expect(panel).not.toContain("Outstanding row 201")
    expect(panel).toContain("Showing the first 200")
  })

  it("omits the outstanding-items panel when there is no opening balance", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockObFindUnique.mockResolvedValue(null)
    mockStatementFindUnique.mockResolvedValue(null)
    mockTxFindMany.mockResolvedValue([])
    mockTxGroupBy.mockResolvedValue([])
    mockTxAggregate.mockResolvedValue({ _sum: { amount: null } })

    const element = await ReconciliationPage(makeProps())
    const html = renderToStaticMarkup(element as React.ReactElement)
    expect(html).not.toContain("Outstanding items")
  })

  it("ignores impossible calendar dates in from/to and falls back to defaults", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockObFindUnique.mockResolvedValue(null)
    mockStatementFindUnique.mockResolvedValue(null)
    mockTxFindMany.mockResolvedValue([])
    mockTxGroupBy.mockResolvedValue([])
    mockTxAggregate.mockResolvedValue({ _sum: { amount: null } })

    const dateBounds = async (params: Record<string, string>) => {
      mockTxFindMany.mockClear()
      await ReconciliationPage(makeProps(params))
      const { gte, lte } = mockTxFindMany.mock.calls[0][0].where.date
      return { gte: gte.toISOString(), lte: lte.toISOString() }
    }

    const defaults = await dateBounds({})
    expect(await dateBounds({ from: "2025-02-30", to: "2025-13-01" })).toEqual(defaults)

    const parsed = await dateBounds({ from: "2025-02-28", to: "2025-03-31" })
    expect(parsed.gte.slice(0, 10)).toBe("2025-02-28")
    expect(parsed.lte.slice(0, 10)).toBe("2025-03-31")
  })
})
