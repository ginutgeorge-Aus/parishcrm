/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("NEXT_REDIRECT") }) }))
jest.mock("next/link", () => ({ __esModule: true, default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    pettyCashSession: { findMany: jest.fn(), findFirst: jest.fn() },
    person: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({})),
  },
}))
jest.mock("@/lib/actions/pettyCashSession", () => ({ ensureWeeklySession: jest.fn().mockResolvedValue({ status: "exists", provisional: false }) }))
jest.mock("@/lib/pettyCashTransferCandidates", () => ({ listImportedTransferCandidates: jest.fn() }))
jest.mock("@/lib/cashOnHand", () => ({
  ...jest.requireActual("@/lib/cashOnHand"),
  getSessionsCash: jest.fn().mockResolvedValue({ runningCents: 12000, comparableCents: 12000 }),
  getCashLedgerCents: jest.fn().mockResolvedValue(11000),
}))
jest.mock("@/components/petty-cash/PettyCashFilters", () => ({ PettyCashFilters: () => <i /> }))
jest.mock("@/components/petty-cash/DeleteSessionButton", () => ({ DeleteSessionButton: () => <i /> }))

import PettyCashPage from "@/app/(dashboard)/accounting/petty-cash/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { listImportedTransferCandidates } from "@/lib/pettyCashTransferCandidates"
import { getCashLedgerCents, getSessionsCash } from "@/lib/cashOnHand"

const openSession = {
  id: 7, title: "Sunday 2026-12-13", status: "OPEN", openedAt: new Date("2026-12-13T00:00:00Z"), openingBalance: "0.00",
  closingVariance: null, custodian: { firstName: "Sam", lastName: "Example" }, receipts: [], expenses: [], transfers: [],
}

async function render() {
  return renderToStaticMarkup(await PettyCashPage({ searchParams: Promise.resolve({}) }))
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.pettyCashSession.findMany as jest.Mock).mockResolvedValue([openSession])
  ;(prisma.pettyCashSession.findFirst as jest.Mock).mockResolvedValue({ id: 7 })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
})

it("warns editors about imported cash-outs not yet adopted, linking to the open session", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({
    options: [{ id: 1, date: "2026-12-01", amount: "100.00", description: "x" }, { id: 2, date: "2026-12-02", amount: "50.50", description: "y" }],
    truncated: false,
  })
  const html = await render()
  expect(html).toContain("2 imported cash-outs")
  expect(html).toContain("$150.50")
  expect(html).toContain('href="/accounting/petty-cash/sessions/7/transfer/new"')
})

it("links the open session even when the list filters hide it", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.pettyCashSession.findMany as jest.Mock).mockResolvedValue([{ ...openSession, id: 3, status: "CLOSED" }])
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({ options: [{ id: 1, date: "2026-12-01", amount: "10.00", description: "x" }], truncated: false })
  const html = await render()
  expect(prisma.pettyCashSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "OPEN" } }))
  expect(html).toContain('href="/accounting/petty-cash/sessions/7/transfer/new"')
  expect(html).not.toContain("Open a session to review them")
})

it("says there is no open session only when none exists", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.pettyCashSession.findFirst as jest.Mock).mockResolvedValue(null)
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({ options: [{ id: 1, date: "2026-12-01", amount: "10.00", description: "x" }], truncated: false })
  expect(await render()).toContain("Open a session to review them")
})

it("labels a truncated candidate total as a lower bound", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({
    options: [{ id: 1, date: "2026-12-01", amount: "100.00", description: "x" }],
    truncated: true,
  })
  const html = await render()
  expect(html).toContain("At least 1 imported cash-outs")
  expect(html).toContain("the newest 1 total $100.00; older ones may exist")
  expect(html).not.toContain("1+ imported")
})

it("still warns when the scan was truncated and returned no options", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({ options: [], truncated: true })
  expect(await render()).toContain("scan hit its limit")
})

it("shows no warning when nothing is unadopted", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({ options: [], truncated: false })
  expect(await render()).not.toContain("imported cash-out")
})

it("shows one cash-on-hand figure and flags drift against the cash ledger", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  const html = await render()
  expect(html).toContain("$120.00")
  expect(html).toContain("Cash ledger balance as at today is $110.00")
  expect(html).toContain("$10.00 higher")
})

it("says the figures match when sessions equal the cash ledger", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getCashLedgerCents as jest.Mock).mockResolvedValueOnce(12000)
  expect(await render()).toContain("Matches the cash ledger balance")
})

it("explains when there is no cash ledger to compare with", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getCashLedgerCents as jest.Mock).mockResolvedValueOnce(null)
  const html = await render()
  expect(html).toContain("$120.00")
  expect(html).toContain("opening balance for every cash account")
})

it("shows a placeholder when there is no session figure", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getSessionsCash as jest.Mock).mockResolvedValueOnce(null)
  expect(await render()).toContain("No session figure available yet")
})

it("shows the running balance and says the comparison is unavailable when the variance chain cannot be traced", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getSessionsCash as jest.Mock).mockResolvedValueOnce({ runningCents: 9000, comparableCents: null })
  const html = await render()
  expect(html).toContain("$90.00")
  expect(html).toContain("Ledger comparison unavailable")
  expect(html).not.toContain("Matches the cash ledger")
})

it("shows the unadjusted running balance as the headline while comparing on the adjusted basis", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getSessionsCash as jest.Mock).mockResolvedValueOnce({ runningCents: 9000, comparableCents: 10000 })
  ;(getCashLedgerCents as jest.Mock).mockResolvedValueOnce(10000)
  const html = await render()
  expect(html).toContain("$90.00")
  expect(html).toContain("Matches the cash ledger balance")
})

it("still renders the list, with the figure blanked, when the ledger lookup fails", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  ;(getCashLedgerCents as jest.Mock).mockRejectedValueOnce(new Error("db"))
  const html = await render()
  expect(html).toContain("No session figure available yet")
  expect(html).not.toContain("opening balance for every cash account")
  expect(html).toContain("Sunday 2026-12-13")
})

it("does not read candidates for read-only roles", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  const html = await render()
  expect(listImportedTransferCandidates).not.toHaveBeenCalled()
  expect(html).not.toContain("imported cash-out")
})
