import { pickLatestSession, sessionCashCents, compareCashOnHand, getCashLedgerCents, getSessionsCashCents } from "@/lib/cashOnHand"
import { prisma } from "@/lib/prisma"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    pettyCashSession: { findMany: jest.fn(), findUnique: jest.fn() },
    auditLog: { findFirst: jest.fn() },
    paymentAccount: { findMany: jest.fn() },
    accountOpeningBalance: { findMany: jest.fn() },
    transaction: { aggregate: jest.fn() },
  },
}))

const s = (id: number, title: string, openedAt = "2026-01-01T00:00:00Z") => ({ id, title, openedAt: new Date(openedAt) })

describe("pickLatestSession", () => {
  it("picks the session dated latest, not the one opened last", () => {
    const latest = pickLatestSession([s(1, "14-DEC-2025"), s(2, "21-DEC-2025", "2025-01-01T00:00:00Z"), s(3, "07-DEC-2025", "2026-06-01T00:00:00Z")])
    expect(latest?.id).toBe(2)
  })
  it("returns null for no sessions", () => {
    expect(pickLatestSession([])).toBeNull()
  })
  it("breaks a full tie by higher id", () => {
    expect(pickLatestSession([s(5, "14-DEC-2025"), s(6, "14-DEC-2025")])?.id).toBe(6)
    expect(pickLatestSession([s(6, "14-DEC-2025"), s(5, "14-DEC-2025")])?.id).toBe(6)
  })
})

describe("sessionCashCents", () => {
  const base = { openingBalance: "100.00", receipts: [{ amount: "50.00" }], expenses: [{ amount: "20.00" }], transfers: [{ amount: "10.00" }] }
  it("is the running balance (opening + receipts - expenses - transfers)", () => {
    expect(sessionCashCents(base)).toBe(12000)
  })
})

describe("compareCashOnHand", () => {
  it("matches when equal", () => {
    expect(compareCashOnHand(12000, 12000)).toEqual({ sessionsCents: 12000, ledgerCents: 12000, differenceCents: 0, status: "match" })
  })
  it("reports drift as sessions minus ledger", () => {
    expect(compareCashOnHand(12000, 11000)).toMatchObject({ differenceCents: 1000, status: "drift" })
  })
  it("reports no-ledger when no ledger figure exists", () => {
    expect(compareCashOnHand(12000, null)).toMatchObject({ differenceCents: null, status: "no-ledger" })
  })
})

describe("getSessionsCashCents", () => {
  it("reads the latest session by date, ignoring list filters", async () => {
    const m = prisma as unknown as { pettyCashSession: { findMany: jest.Mock; findUnique: jest.Mock } }
    m.pettyCashSession.findMany.mockResolvedValue([s(1, "14-DEC-2025"), s(2, "21-DEC-2025")])
    m.pettyCashSession.findUnique.mockResolvedValue({
      openingBalance: "10.00", receipts: [{ amount: "5.00" }], expenses: [], transfers: [],
    })
    expect(await getSessionsCashCents()).toBe(1500)
    expect(m.pettyCashSession.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 2 } }))
  })
  it("reads through a supplied transaction client instead of the global one", async () => {
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "14-DEC-2025")]),
        findUnique: jest.fn().mockResolvedValue({ openingBalance: "1.00", receipts: [], expenses: [], transfers: [] }),
      },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    }
    expect(await getSessionsCashCents(tx as never)).toBe(100)
    expect(tx.pettyCashSession.findMany).toHaveBeenCalled()
  })
  it("excludes counted variances inherited through the auto-open chain", async () => {
    // Session 3 auto-opened from 2 (counted $5 short), 2 auto-opened from 1 (counted $2 over), 1 is manual.
    const carried: Record<number, number | undefined> = { 3: 2, 2: 1 }
    const closed: Record<number, string> = { 2: "-5.00", 1: "2.00" }
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "07-DEC-2025"), s(2, "14-DEC-2025"), s(3, "21-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === 3
            ? { openingBalance: "95.00", receipts: [], expenses: [], transfers: [] }
            : { status: "CLOSED", closingVariance: closed[where.id] }),
      },
      auditLog: {
        findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => {
          const from = carried[where.resourceId]
          return from === undefined ? null : { metadata: { carriedFromSessionId: from } }
        }),
      },
    }
    // 9500 running balance - (-500 + 200) = 9800: the ledger never saw either variance.
    expect(await getSessionsCashCents(tx as never)).toBe(9800)
  })
  it("ignores a still-open prior and a count-less close", async () => {
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "07-DEC-2025"), s(2, "14-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === 2
            ? { openingBalance: "10.00", receipts: [], expenses: [], transfers: [] }
            : { status: "OPEN", closingVariance: null }),
      },
      auditLog: { findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => (where.resourceId === 2 ? { metadata: { carriedFromSessionId: 1 } } : null)) },
    }
    expect(await getSessionsCashCents(tx as never)).toBe(1000)
  })
  it("returns null with no sessions", async () => {
    const m = prisma as unknown as { pettyCashSession: { findMany: jest.Mock } }
    m.pettyCashSession.findMany.mockResolvedValue([])
    expect(await getSessionsCashCents()).toBeNull()
  })
})

describe("getCashLedgerCents", () => {
  beforeEach(() => jest.clearAllMocks())

  it("returns null when no CASH account has an opening balance", async () => {
    ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([{ id: 3 }])
    ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([])
    expect(await getCashLedgerCents(new Date("2026-02-01T00:00:00Z"))).toBeNull()
  })

  it("is opening + income - expense from the anchor date", async () => {
    ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([{ id: 3 }])
    ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([
      { paymentAccountId: 3, amount: "100.00", asOfDate: new Date("2026-01-01T00:00:00Z") },
    ])
    ;(prisma.transaction.aggregate as jest.Mock)
      .mockResolvedValueOnce({ _sum: { amount: "75.50" } })
      .mockResolvedValueOnce({ _sum: { amount: "20.25" } })
    expect(await getCashLedgerCents(new Date("2026-02-01T00:00:00Z"))).toBe(15525)
  })

  it("returns null when only some CASH accounts have an opening balance", async () => {
    ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([{ id: 3 }, { id: 4 }])
    ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([
      { paymentAccountId: 3, amount: "100.00", asOfDate: new Date("2026-01-01T00:00:00Z") },
    ])
    expect(await getCashLedgerCents(new Date("2026-02-01T00:00:00Z"))).toBeNull()
  })

  it("returns null when the anchor is after the as-at date", async () => {
    ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([{ id: 3 }])
    ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([
      { paymentAccountId: 3, amount: "100.00", asOfDate: new Date("2026-03-01T00:00:00Z") },
    ])
    expect(await getCashLedgerCents(new Date("2026-02-01T00:00:00Z"))).toBeNull()
    expect(prisma.transaction.aggregate).not.toHaveBeenCalled()
  })
})
