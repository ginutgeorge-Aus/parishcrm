/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("NEXT_REDIRECT") }) }))
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => children }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    transaction: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    account: { count: jest.fn().mockResolvedValue(0) },
    accountOpeningBalance: { findMany: jest.fn() },
  },
}))
jest.mock("@/lib/paymentAccounts", () => ({ getPaymentAccounts: jest.fn() }))
jest.mock("@/components/ui/button", () => ({ Button: ({ children }: { children: React.ReactNode }) => children }))

import AccountingPage from "@/app/(dashboard)/accounting/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { getPaymentAccounts } from "@/lib/paymentAccounts"

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(getPaymentAccounts as jest.Mock).mockResolvedValue([{ id: 1, name: "Main Bank" }, { id: 2, name: "Cash Box" }])
})

it("shows opening balance + movement since its date; accounts without one show a dash and a setup link", async () => {
  ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([
    { paymentAccountId: 1, amount: { toString: () => "1000.00" }, asOfDate: new Date("2026-07-01T00:00:00Z") },
  ])
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([
    { paymentAccountId: 1, type: "INCOME", _sum: { amount: { toString: () => "250.00" } } },
    { paymentAccountId: 1, type: "EXPENSE", _sum: { amount: { toString: () => "50.00" } } },
  ])
  const html = renderToStaticMarkup(await AccountingPage())
  expect(html).toContain("+$1,200.00")
  expect(html).toContain("opening balance as of 01/07/2026")
  expect(html).toContain("Cash Box")
  expect(html).toContain("Set opening balance")
  // Cash Box has no opening balance: its tile shows the dash, not a fallback figure.
  const cashTile = html.slice(html.indexOf("Cash Box"), html.indexOf("Set opening balance"))
  expect(cashTile).toContain("—")
  expect(cashTile).not.toContain("$")
  expect(prisma.transaction.groupBy).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        type: { in: ["INCOME", "EXPENSE"] },
        OR: [{ paymentAccountId: 1, date: { gte: new Date("2026-07-01T00:00:00Z") } }],
      },
    }),
  )
})

it("skips the movement query when no account has an opening balance", async () => {
  ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([])
  await AccountingPage()
  expect(prisma.transaction.groupBy).not.toHaveBeenCalled()
})

it("shows a dash, not the opening amount, while the opening date is still in the future", async () => {
  ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([
    { paymentAccountId: 1, amount: { toString: () => "1000.00" }, asOfDate: new Date("2999-01-01T00:00:00Z") },
  ])
  ;(prisma.transaction.groupBy as jest.Mock).mockResolvedValue([])
  const html = renderToStaticMarkup(await AccountingPage())
  expect(html).not.toContain("$1,000.00")
  expect(html).toContain("opening balance as of 01/01/2999")
  // Scope to the Main Bank tile (up to the next tile): it must show the dash itself.
  const mainTile = html.slice(html.indexOf("Main Bank"), html.indexOf("Cash Box"))
  expect(mainTile).toContain("—")
  expect(mainTile).not.toContain("$")
})
