/** @jest-environment node */

// this print page had a NaN/lower-bound id guard but was missing the
// upper-bound check (`id > 2147483647`) that its sibling print pages
// (memberships, events registrations) already carry.

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/headers", () => ({
  headers: jest.fn().mockResolvedValue({ get: jest.fn().mockReturnValue(null) }),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: { pettyCashSession: { findUnique: jest.fn() } },
}))
// Pin the zone: the page formats instants in APP_TIMEZONE, which is deploy config.
jest.mock("@/lib/appConfig", () => ({ ...jest.requireActual("@/lib/appConfig"), APP_TIMEZONE: "Australia/Sydney" }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: jest.fn((v: string) => v) }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => { throw new Error("REDIRECT") }),
  notFound: jest.fn(() => { throw new Error("NOT_FOUND") }),
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { notFound } from "next/navigation"
import { renderToStaticMarkup } from "react-dom/server"
import PettyCashPrintPage from "@/app/(print)/petty-cash/sessions/[id]/print/page"

const mockAuth = auth as jest.Mock
const mockFindUnique = prisma.pettyCashSession.findUnique as jest.Mock
const mockNotFound = notFound as unknown as jest.Mock

const makeProps = (id: string) => ({ params: Promise.resolve({ id }) })

beforeEach(() => jest.clearAllMocks())

describe("PettyCashPrintPage id guard", () => {
  it("notFound for a non-numeric id", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await expect(PettyCashPrintPage(makeProps("abc"))).rejects.toThrow("NOT_FOUND")
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("notFound for id <= 0", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await expect(PettyCashPrintPage(makeProps("0"))).rejects.toThrow("NOT_FOUND")
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("notFound for id above the Postgres int4 bound", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await expect(PettyCashPrintPage(makeProps("99999999999"))).rejects.toThrow("NOT_FOUND")
    expect(mockNotFound).toHaveBeenCalled()
    expect(mockFindUnique).not.toHaveBeenCalled()
  })
})

describe("PettyCashPrintPage dates", () => {
  const baseSession = (closedAt: Date | null) => ({
    id: 5,
    title: "March float",
    status: closedAt ? "CLOSED" : "OPEN",
    openingBalance: "100.00",
    openedAt: new Date("2026-03-01T00:00:00Z"),
    closedAt,
    custodian: { firstName: "Sam", lastName: "Doe" },
    receipts: [],
    expenses: [],
    transfers: [],
  })

  /**
   * Renders the print page for a session with the given closedAt.
   * @param closedAt close timestamp, or null for an open session
   */
  async function render(closedAt: Date | null): Promise<string> {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue(baseSession(closedAt))
    return renderToStaticMarkup(await PettyCashPrintPage(makeProps("5")))
  }

  it("prints the closed date as dd/mm/yyyy", async () => {
    const html = await render(new Date("2026-03-31T00:00:00Z"))
    expect(html).toContain("Opened: 01/03/2026")
    expect(html).toContain("Closed: 31/03/2026")
  })

  it("prints an em dash for an open session", async () => {
    const html = await render(null)
    expect(html).toContain("Closed: —")
  })
})
