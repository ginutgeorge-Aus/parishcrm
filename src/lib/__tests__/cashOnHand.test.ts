import { pickLatestSession, sessionCashCents, compareCashOnHand, getCashLedgerCents, getSessionsCash } from "@/lib/cashOnHand"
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

describe("getSessionsCash", () => {
  beforeEach(() => {
    ;(prisma.accountOpeningBalance.findMany as jest.Mock).mockResolvedValue([])
  })
  it("reads the latest session by date, ignoring list filters", async () => {
    const m = prisma as unknown as { pettyCashSession: { findMany: jest.Mock; findUnique: jest.Mock } }
    m.pettyCashSession.findMany.mockResolvedValue([s(1, "14-DEC-2025"), s(2, "21-DEC-2025")])
    m.pettyCashSession.findUnique.mockResolvedValue({
      openingBalance: "10.00", receipts: [{ amount: "5.00" }], expenses: [], transfers: [],
    })
    expect(await getSessionsCash()).toEqual({ runningCents: 1500, comparableCents: 1500 })
    expect(m.pettyCashSession.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 2 } }))
  })
  it("reads through a supplied transaction client instead of the global one", async () => {
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "14-DEC-2025")]),
        findUnique: jest.fn().mockResolvedValue({ openingBalance: "1.00", receipts: [], expenses: [], transfers: [] }),
      },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 100, comparableCents: 100 })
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
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    // 9500 running balance - (-500 + 200) = 9800: the ledger never saw either variance.
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9500, comparableCents: 9800 })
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
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 1000, comparableCents: 1000 })
  })
  it("skips a variance closed before the CASH opening-balance anchor (baseline already counts it)", async () => {
    // Session 2 auto-opened from 1 (counted $10 short, closed 2025-12-14); CASH opening balance anchored 2025-12-21.
    const mk = (anchor: string) => ({
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "14-DEC-2025"), s(2, "21-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === 2
            ? { openingBalance: "90.00", receipts: [], expenses: [], transfers: [] }
            : { status: "CLOSED", closingVariance: "-10.00", closedAt: new Date("2025-12-14T05:00:00Z"), title: "14-DEC-2025", openedAt: new Date("2025-12-07T00:00:00Z") }),
      },
      auditLog: { findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => (where.resourceId === 2 ? { metadata: { carriedFromSessionId: 1 } } : null)) },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([{ asOfDate: new Date(anchor) }]) },
    })
    expect(await getSessionsCash(mk("2025-12-21T00:00:00Z") as never)).toEqual({ runningCents: 9000, comparableCents: 9000 })
    // Anchor earlier than the close: the variance happened inside the ledger period, so it is still excluded from drift.
    expect(await getSessionsCash(mk("2025-12-01T00:00:00Z") as never)).toEqual({ runningCents: 9000, comparableCents: 10000 })
  })
  it("treats a close on the anchor day as already in the baseline (as-of dates sit at 00:00 UTC)", async () => {
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "14-DEC-2025"), s(2, "21-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === 2
            ? { openingBalance: "90.00", receipts: [], expenses: [], transfers: [] }
            : { status: "CLOSED", closingVariance: "-10.00", closedAt: new Date("2025-12-14T15:00:00Z"), title: "14-DEC-2025", openedAt: new Date("2025-12-07T00:00:00Z") }),
      },
      auditLog: { findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => (where.resourceId === 2 ? { metadata: { carriedFromSessionId: 1 } } : null)) },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([{ asOfDate: new Date("2025-12-14T00:00:00Z") }]) },
    }
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9000, comparableCents: 9000 })
  })
  it("skips a prior's variance when its successor had already closed (the count never rolled in)", async () => {
    // 3 auto-opened from 2, 2 auto-opened from 1. 2 closed (05:00) BEFORE 1 closed (09:00): 1's count never reached 2 or 3.
    // 2's own variance (-$5) did reach 3 through the close-time roll-forward.
    const carried: Record<number, number | undefined> = { 3: 2, 2: 1 }
    const rows: Record<number, object> = {
      2: { status: "CLOSED", closingVariance: "-5.00", closedAt: new Date("2025-12-20T05:00:00Z"), title: "14-DEC-2025", openedAt: new Date("2025-12-14T00:00:00Z") },
      1: { status: "CLOSED", closingVariance: "-10.00", closedAt: new Date("2025-12-20T09:00:00Z"), title: "07-DEC-2025", openedAt: new Date("2025-12-07T00:00:00Z") },
    }
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1, "07-DEC-2025"), s(2, "14-DEC-2025"), s(3, "21-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where, select }: { where: { id: number }; select: object }) =>
          where.id === 3 && "receipts" in select ? { openingBalance: "95.00", receipts: [], expenses: [], transfers: [] }
            : where.id === 3 ? { status: "OPEN", closedAt: null }
            : rows[where.id]),
      },
      auditLog: {
        findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => {
          const from = carried[where.resourceId]
          return from === undefined ? null : { metadata: { carriedFromSessionId: from } }
        }),
      },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    // Only 2's -$5 counts: 9500 - (-500) = 10000 (not 9500 - (-1500) = 11000).
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9500, comparableCents: 10000 })
  })
  it("reports no comparison basis when the auto-open chain exceeds the walk limit", async () => {
    // Every session carries from the previous one (endless chain), so the 200-hop walk is partial.
    const tx = {
      pettyCashSession: {
        findMany: jest.fn().mockResolvedValue([s(1000, "21-DEC-2025")]),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === 1000
            ? { openingBalance: "10.00", receipts: [], expenses: [], transfers: [] }
            : { status: "CLOSED", closingVariance: "-1.00" }),
      },
      auditLog: { findFirst: jest.fn().mockImplementation(async ({ where }: { where: { resourceId: number } }) => ({ metadata: { carriedFromSessionId: where.resourceId - 1 } })) },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 1000, comparableCents: null })
  })
  it("returns null with no sessions", async () => {
    const m = prisma as unknown as { pettyCashSession: { findMany: jest.Mock } }
    m.pettyCashSession.findMany.mockResolvedValue([])
    expect(await getSessionsCash()).toBeNull()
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
