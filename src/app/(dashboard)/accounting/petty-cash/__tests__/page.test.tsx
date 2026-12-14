import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("NEXT_REDIRECT") }) }))
jest.mock("next/link", () => ({ __esModule: true, default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    pettyCashSession: { findMany: jest.fn() },
    person: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock("@/lib/actions/pettyCashSession", () => ({ ensureWeeklySession: jest.fn().mockResolvedValue({ status: "exists", provisional: false }) }))
jest.mock("@/lib/pettyCashTransferCandidates", () => ({ listImportedTransferCandidates: jest.fn() }))
jest.mock("@/components/petty-cash/PettyCashFilters", () => ({ PettyCashFilters: () => <i /> }))
jest.mock("@/components/petty-cash/DeleteSessionButton", () => ({ DeleteSessionButton: () => <i /> }))

import PettyCashPage from "@/app/(dashboard)/accounting/petty-cash/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { listImportedTransferCandidates } from "@/lib/pettyCashTransferCandidates"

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

it("shows no warning when nothing is unadopted", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(listImportedTransferCandidates as jest.Mock).mockResolvedValue({ options: [], truncated: false })
  expect(await render()).not.toContain("imported cash-out")
})

it("does not read candidates for read-only roles", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4", role: "AUDITOR" } })
  const html = await render()
  expect(listImportedTransferCandidates).not.toHaveBeenCalled()
  expect(html).not.toContain("imported cash-out")
})
