/** @jest-environment node */

// Regression test for: the inline Giving History card on the family
// detail page rendered Transaction.description as ciphertext because it was
// never decrypted (the /giving subpage decrypts; this page did not).

jest.mock("@/lib/featureFlags")
// Async server card with its own data reads; covered in components/pastoral tests.
jest.mock("@/components/pastoral/FollowUpCard", () => ({ FollowUpCard: () => null }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    family: { findUnique: jest.fn() },
    transaction: { findMany: jest.fn() },
    familyUpdateSubmission: { findFirst: jest.fn() },
    person: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock("@/lib/crypto", () => ({
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/familyActivity", () => ({
  getFamilyLastUpdate: jest.fn().mockResolvedValue(null),
}))
jest.mock("next/navigation", () => ({
  notFound: jest.fn(() => { throw new Error("NOT_FOUND") }),
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { safeDecrypt } from "@/lib/crypto"
import { renderToStaticMarkup } from "react-dom/server"
import FamilyDetailPage from "@/app/(dashboard)/families/[id]/page"
import { getEnabledFeatures } from "@/lib/featureFlags"
import { resolveFeatures } from "@/lib/features"

const mockAuth = auth as jest.Mock
const mockFamilyFindUnique = prisma.family.findUnique as jest.Mock
const mockTransactionFindMany = prisma.transaction.findMany as jest.Mock
const mockSafeDecrypt = safeDecrypt as jest.Mock

beforeEach(() => jest.clearAllMocks())

const makeProps = (id = "1") => ({ params: Promise.resolve({ id }) })

describe("FamilyDetailPage giving history", () => {
  it("decrypts the giving transaction description before rendering", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    mockTransactionFindMany.mockResolvedValue([
      { id: 10, date: new Date("2025-09-15"), description: "enc:Sunday Offering", amount: "100.00" },
    ])

    await FamilyDetailPage(makeProps())

    expect(mockSafeDecrypt).toHaveBeenCalledWith("enc:Sunday Offering")
  })

  it("excludes the internal-transfer account from the giving query (AUD-3-02)", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    mockTransactionFindMany.mockResolvedValue([])
    await FamilyDetailPage(makeProps())
    expect(mockTransactionFindMany.mock.calls[0][0].where).toMatchObject({ isGiving: true, ...{ account: { code: { not: "XFER" } } } })
  })

  it("skips giving and the self-update invite/banner while their features are off", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    ;(getEnabledFeatures as jest.Mock).mockResolvedValueOnce(resolveFeatures({ accounting: false, familyUpdates: false }))
    const html = renderToStaticMarkup(await FamilyDetailPage(makeProps()))
    expect(mockTransactionFindMany).not.toHaveBeenCalled()
    expect(prisma.familyUpdateSubmission.findFirst).not.toHaveBeenCalled()
    expect(html).not.toContain("Giving History")
    expect(html).not.toContain("Invite family to update details")
  })

  it("lists archived members with Restore for ADMIN only (AUD-5-07)", async () => {
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    mockTransactionFindMany.mockResolvedValue([])
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 9, firstName: "Mary", lastName: "Jones" }])
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const html = renderToStaticMarkup(await FamilyDetailPage(makeProps()))
    expect(html).toContain("Archived members (1)")
    expect(html).toContain("Mary Jones")
    expect(html).toContain("Restore")
    ;(prisma.person.findMany as jest.Mock).mockClear()
    mockAuth.mockResolvedValue({ user: { role: "PASTOR", id: "1" } })
    const pastorHtml = renderToStaticMarkup(await FamilyDetailPage(makeProps()))
    expect(prisma.person.findMany).not.toHaveBeenCalled()
    expect(pastorHtml).not.toContain("Archived members")
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
  })

  it("shows the Giving History card to a read-only accounting role (OFFICE_ADMIN)", async () => {
    // Gated on canViewAccounting (read), not canAccessAccounting (mutate), so
    // OFFICE_ADMIN/AUDITOR see the card — matching the standalone /giving page.
    mockAuth.mockResolvedValue({ user: { role: "OFFICE_ADMIN", id: "1" } })
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    mockTransactionFindMany.mockResolvedValue([
      { id: 10, date: new Date("2025-09-15"), description: "enc:Sunday Offering", amount: "100.00" },
    ])

    const html = renderToStaticMarkup(await FamilyDetailPage(makeProps()))

    // The giving query ran (card is rendered) rather than being short-circuited.
    expect(mockTransactionFindMany).toHaveBeenCalled()
    expect(html).toContain("Sunday Offering")
  })

  it.each([
    ["OFFICE_ADMIN", false],
    ["ADMIN", true],
    ["PASTOR", true],
  ])("links giving rows to the transaction edit page only for accounting mutators — %s", async (role, linked) => {
    mockAuth.mockResolvedValue({ user: { role, id: "1" } })
    mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
    mockTransactionFindMany.mockResolvedValue([
      { id: 10, date: new Date("2025-09-15"), description: "enc:Sunday Offering", amount: "100.00" },
    ])

    const html = renderToStaticMarkup(await FamilyDetailPage(makeProps()))

    expect(html).toContain("Sunday Offering")
    expect(html.includes("/accounting/transactions/10/edit")).toBe(linked)
  })

  it("buckets a UTC-midnight transaction date into its UTC year, not a shifted local year", async () => {
    // date.getFullYear() (server-local) shifts a Jan-1 UTC-midnight anchor back
    // to the previous year on any negative-UTC-offset server. Force one here so
    // the regression reproduces regardless of the machine running the suite.
    const originalTz = process.env.TZ
    process.env.TZ = "America/New_York"
    try {
      mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
      mockFamilyFindUnique.mockResolvedValue({ id: 1, name: "Smith Family", people: [] })
      mockTransactionFindMany.mockResolvedValue([
        { id: 11, date: new Date("2025-01-01T00:00:00.000Z"), description: "enc:New Year Offering", amount: "50.00" },
      ])

      const html = renderToStaticMarkup(await FamilyDetailPage(makeProps()))

      expect(html).toContain("2025")
      expect(html).not.toContain("2024")
    } finally {
      process.env.TZ = originalTz
    }
  })
})
