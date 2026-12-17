import { render } from "@testing-library/react"
import FundReportPage from "../page"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("REDIRECT") }) }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn() }))
jest.mock("@/components/accounting/YearSelector", () => ({ YearSelector: () => <div /> }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    transaction: { groupBy: jest.fn() },
    fund: { findMany: jest.fn() },
  },
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([])
  ;(prisma.fund.findMany as jest.Mock).mockResolvedValue([])
})

it("excludes the internal-transfer account from the fund groupBy (AUD-3-02)", async () => {
  render(await FundReportPage({ searchParams: Promise.resolve({}) }))
  const arg = (prisma.transaction.groupBy as jest.Mock).mock.calls[0][0]
  expect(arg.where).toMatchObject({ account: { code: { not: "XFER" } } })
})

it("links the folded General fund row to fund=general:<id> so the list includes unassigned rows (#1230)", async () => {
  ;(prisma.fund.findMany as jest.Mock).mockResolvedValue([{ id: 3, name: "General" }, { id: 4, name: "Building" }])
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([
    { fundId: 3, type: "INCOME", _sum: { amount: "20.00" } },
    { fundId: null, type: "INCOME", _sum: { amount: "5.00" } },
    { fundId: 4, type: "INCOME", _sum: { amount: "1.00" } },
  ])
  const { container } = render(await FundReportPage({ searchParams: Promise.resolve({ year: "2026" }) }))
  const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"))
  expect(hrefs).toContain("/accounting/transactions?fund=general:3&from=2026-07-01&to=2027-06-30")
  expect(hrefs).toContain("/accounting/transactions?fund=4&from=2026-07-01&to=2027-06-30")
})

it("links the unassigned-only row to fund=none when no General fund exists", async () => {
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([{ fundId: null, type: "INCOME", _sum: { amount: "5.00" } }])
  const { container } = render(await FundReportPage({ searchParams: Promise.resolve({ year: "2026" }) }))
  expect(Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"))).toContain("/accounting/transactions?fund=none&from=2026-07-01&to=2027-06-30")
})

it("scopes drill-down links to the report FY for a past year", async () => {
  ;(prisma.fund.findMany as jest.Mock).mockResolvedValue([{ id: 3, name: "General" }])
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([{ fundId: 3, type: "INCOME", _sum: { amount: "20.00" } }])
  const { container } = render(await FundReportPage({ searchParams: Promise.resolve({ year: "2024" }) }))
  expect(Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"))).toContain(
    "/accounting/transactions?fund=general:3&from=2024-07-01&to=2025-06-30",
  )
})
