import { pickLatestSession, sessionCashCents, compareCashOnHand, getCashLedgerCents, getSessionsCash } from "@/lib/cashOnHand"
import { prisma } from "@/lib/prisma"

jest.mock("@/lib/prisma", () => ({
  prisma: {
    pettyCashSession: { findMany: jest.fn(), findUnique: jest.fn() },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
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
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue([]) },
    }
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 100, comparableCents: 100 })
    expect(tx.pettyCashSession.findMany).toHaveBeenCalled()
  })
  type Row = { id: number; title: string; openedAt?: string; status?: string; closingVariance?: string | null; closedAt?: string }
  // Builds a transaction client from a session table, the auto-open provenance (id -> carried-from id) and CASH anchors.
  const mkTx = (rows: Row[], carried: Record<number, number>, anchors: string[] = []) => {
    const full = (r: Row) => ({
      ...r,
      openedAt: new Date(r.openedAt ?? "2025-01-01T00:00:00Z"),
      closedAt: r.closedAt ? new Date(r.closedAt) : null,
      closingVariance: r.closingVariance ?? null,
      status: r.status ?? "OPEN",
    })
    const byId = new Map(rows.map((r) => [r.id, full(r)]))
    const latestId = rows.reduce((m, r) => (r.id > m ? r.id : m), 0)
    return {
      pettyCashSession: {
        findMany: jest.fn().mockImplementation(async ({ where }: { where?: { id?: { in: number[] } } }) =>
          where?.id ? where.id.in.map((i) => byId.get(i)).filter(Boolean) : rows.map(full)),
        findUnique: jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) =>
          where.id === latestId ? { openingBalance: LATEST_OPENING, receipts: [], expenses: [], transfers: [] } : byId.get(where.id)),
      },
      auditLog: {
        findMany: jest.fn().mockResolvedValue(Object.entries(carried).map(([id, from]) => ({ resourceId: Number(id), metadata: { carriedFromSessionId: from } }))),
      },
      accountOpeningBalance: { findMany: jest.fn().mockResolvedValue(anchors.map((a) => ({ asOfDate: new Date(a) }))) },
    }
  }
  let LATEST_OPENING = "95.00"
  beforeEach(() => { LATEST_OPENING = "95.00" })

  it("excludes counted variances inherited through the auto-open chain", async () => {
    // Session 3 auto-opened from 2 (counted $5 short), 2 auto-opened from 1 (counted $2 over), 1 is manual.
    const tx = mkTx(
      [
        { id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: "2.00", closedAt: "2025-12-08T00:00:00Z" },
        { id: 2, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-5.00", closedAt: "2025-12-15T00:00:00Z", openedAt: "2025-12-08T01:00:00Z" },
        { id: 3, title: "21-DEC-2025", openedAt: "2025-12-15T01:00:00Z" },
      ],
      { 3: 2, 2: 1 },
    )
    // 9500 running balance - (-500 + 200) = 9800: the ledger never saw either variance.
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9500, comparableCents: 9800 })
  })
  it("walks the chain with two bulk reads, not per hop", async () => {
    const tx = mkTx(
      [
        { id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: "2.00", closedAt: "2025-12-08T00:00:00Z" },
        { id: 2, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-5.00", closedAt: "2025-12-15T00:00:00Z", openedAt: "2025-12-08T01:00:00Z" },
        { id: 3, title: "21-DEC-2025", openedAt: "2025-12-15T01:00:00Z" },
      ],
      { 3: 2, 2: 1 },
    )
    await getSessionsCash(tx as never)
    expect(tx.auditLog.findMany).toHaveBeenCalledTimes(1)
    expect(tx.pettyCashSession.findMany).toHaveBeenCalledTimes(2) // session list + chain rows
  })
  it("ignores a still-open prior", async () => {
    const tx = mkTx([{ id: 1, title: "07-DEC-2025" }, { id: 2, title: "14-DEC-2025" }], { 2: 1 })
    LATEST_OPENING = "10.00"
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 1000, comparableCents: 1000 })
  })
  it("ignores a CLOSED prior whose closingVariance is null (count-less close)", async () => {
    const tx = mkTx([{ id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: null, closedAt: "2025-12-08T00:00:00Z" }, { id: 2, title: "14-DEC-2025", openedAt: "2025-12-08T01:00:00Z" }], { 2: 1 })
    LATEST_OPENING = "10.00"
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 1000, comparableCents: 1000 })
  })
  it("skips a variance closed before the CASH opening-balance anchor (baseline already counts it)", async () => {
    // Session 2 auto-opened from 1 (counted $10 short, closed 2025-12-14); CASH opening balance anchored 2025-12-21.
    const mk = (anchor: string) => {
      LATEST_OPENING = "90.00"
      return mkTx(
        [
          { id: 1, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-14T05:00:00Z" },
          { id: 2, title: "21-DEC-2025", openedAt: "2025-12-14T06:00:00Z" },
        ],
        { 2: 1 },
        [anchor],
      )
    }
    expect(await getSessionsCash(mk("2025-12-21T00:00:00Z") as never)).toEqual({ runningCents: 9000, comparableCents: 9000 })
    // Anchor earlier than the close: the variance happened inside the ledger period, so it is still excluded from drift.
    expect(await getSessionsCash(mk("2025-12-01T00:00:00Z") as never)).toEqual({ runningCents: 9000, comparableCents: 10000 })
  })
  it("reports no comparison when the prior closed on the anchor day (order against the anchor is unknowable)", async () => {
    LATEST_OPENING = "90.00"
    const tx = mkTx(
      [
        { id: 1, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-14T15:00:00Z" },
        { id: 2, title: "21-DEC-2025", openedAt: "2025-12-14T16:00:00Z" },
      ],
      { 2: 1 },
      ["2025-12-14T00:00:00Z"],
    )
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9000, comparableCents: null })
  })
  it("reports no comparison when a count closed between two differing CASH anchors", async () => {
    LATEST_OPENING = "90.00"
    const tx = mkTx(
      [
        { id: 1, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-14T15:00:00Z" },
        { id: 2, title: "21-DEC-2025", openedAt: "2025-12-14T16:00:00Z" },
      ],
      { 2: 1 },
      ["2025-12-01T00:00:00Z", "2025-12-20T00:00:00Z"],
    )
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9000, comparableCents: null })
  })
  it("skips a prior's variance when its successor had already closed (the count never rolled in)", async () => {
    // 3 auto-opened from 2, 2 auto-opened from 1. 2 closed (05:00) BEFORE 1 closed (09:00): 1's count never reached 2 or 3.
    // 2's own variance (-$5) did reach 3 through the close-time roll-forward.
    const tx = mkTx(
      [
        { id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-20T09:00:00Z", openedAt: "2025-12-07T00:00:00Z" },
        { id: 2, title: "14-DEC-2025", status: "CLOSED", closingVariance: "-5.00", closedAt: "2025-12-20T05:00:00Z", openedAt: "2025-12-14T00:00:00Z" },
        { id: 3, title: "21-DEC-2025", openedAt: "2025-12-20T06:00:00Z" },
      ],
      { 3: 2, 2: 1 },
    )
    // Only 2's -$5 counts: 9500 - (-500) = 10000 (not 9500 - (-1500) = 11000).
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9500, comparableCents: 10000 })
  })
  it("skips a count that never reached a later auto-opened session (roll-forward only updates the immediate open successor)", async () => {
    // A(1), B(2), C(3) auto-opened in sequence while predecessors stayed OPEN; A then closes with a -$10 count.
    // Only B's opening was rolled; C (created before A closed) still holds the old balance.
    LATEST_OPENING = "100.00"
    const tx = mkTx(
      [
        { id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-25T00:00:00Z", openedAt: "2025-12-07T00:00:00Z" },
        { id: 2, title: "14-DEC-2025", openedAt: "2025-12-14T00:00:00Z" },
        { id: 3, title: "21-DEC-2025", openedAt: "2025-12-21T00:00:00Z" },
      ],
      { 3: 2, 2: 1 },
    )
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 10000, comparableCents: 10000 })
  })
  it("keeps a count that reached a later session created after the prior closed (it copied the rolled opening)", async () => {
    LATEST_OPENING = "90.00"
    const tx = mkTx(
      [
        { id: 1, title: "07-DEC-2025", status: "CLOSED", closingVariance: "-10.00", closedAt: "2025-12-18T00:00:00Z", openedAt: "2025-12-07T00:00:00Z" },
        { id: 2, title: "14-DEC-2025", openedAt: "2025-12-14T00:00:00Z" },
        { id: 3, title: "21-DEC-2025", openedAt: "2025-12-21T00:00:00Z" },
      ],
      { 3: 2, 2: 1 },
    )
    expect(await getSessionsCash(tx as never)).toEqual({ runningCents: 9000, comparableCents: 10000 })
  })
  it("reports no comparison basis when the auto-open chain exceeds the walk limit", async () => {
    // Every session carries from the previous one (endless chain), so the 200-hop walk is partial.
    const carried: Record<number, number> = {}
    for (let i = 1000; i > 700; i--) carried[i] = i - 1
    LATEST_OPENING = "10.00"
    const tx = mkTx([{ id: 1000, title: "21-DEC-2025" }], carried)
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
