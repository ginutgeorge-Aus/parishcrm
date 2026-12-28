/** @jest-environment node */
jest.mock("@/lib/rateLimit", () => jest.requireActual("@/test-utils/memoryRateLimit"))
jest.mock("@/lib/prisma", () => {
  // Distinct tx object so tests prove writes happen on the transaction client, not the root client.
  const txClient = { rosterAssignment: { updateMany: jest.fn() } }
  const m = {
    rosterAssignment: { findUnique: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
    __tx: txClient,
  }
  m.$transaction.mockImplementation((fn: (tx: typeof txClient) => unknown) => fn(txClient))
  return { prisma: m }
})
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))

import { prisma } from "@/lib/prisma"
import { logAuditTx as logAuditTxFn } from "@/lib/audit"
import { issueRosterToken } from "@/lib/rosterToken"
import { rosterSecret, previewRosterResponse, applyRosterResponse } from "@/lib/rosterConfirm"
import { __resetRateLimit } from "@/test-utils/memoryRateLimit"

const findUnique = (prisma as unknown as { rosterAssignment: { findUnique: jest.Mock } }).rosterAssignment.findUnique
const rootUpdateMany = (prisma as unknown as { rosterAssignment: { updateMany: jest.Mock } }).rosterAssignment.updateMany
const tx = (prisma as unknown as { __tx: { rosterAssignment: { updateMany: jest.Mock } } }).__tx
const updateMany = tx.rosterAssignment.updateMany
const logAuditTx = logAuditTxFn as jest.Mock

const C = { ip: "1.1.1.1", key: "1.1.1.1" }
const NOW = Date.UTC(2026, 10, 1)
const FUTURE = new Date(NOW + 86_400_000)
const tok = (action: "confirm" | "decline", id = "7", ttl = 60_000) =>
  issueRosterToken(id, action, rosterSecret(), NOW, ttl)

const row = (over: Record<string, unknown> = {}) => ({
  id: 7,
  status: "PENDING",
  person: { archivedAt: null },
  slot: { role: { name: "Reader" }, service: { title: "Sunday Divine Liturgy", date: FUTURE, endsAt: FUTURE } },
  ...over,
})

beforeEach(() => {
  process.env.AUTH_SECRET = "test-auth-secret-0123456789abcdef0123456789"
  jest.clearAllMocks()
  __resetRateLimit()
  updateMany.mockResolvedValue({ count: 1 })
  jest.spyOn(Date, "now").mockReturnValue(NOW)
})

afterEach(() => jest.restoreAllMocks())

describe("previewRosterResponse", () => {
  it("returns only role, service and date for a valid token", async () => {
    findUnique.mockResolvedValue(row())
    const r = await previewRosterResponse(tok("confirm"), C, NOW)
    expect(r).toEqual({ ok: true, action: "confirm", role: "Reader", title: "Sunday Divine Liturgy", date: FUTURE, status: "PENDING" })
    expect(JSON.stringify(r)).not.toMatch(/person/)
  })

  it("rejects bad, expired and unknown tokens", async () => {
    expect((await previewRosterResponse("garbage", C, NOW)).ok).toBe(false)
    expect((await previewRosterResponse(tok("confirm"), C, NOW + 120_000)).ok).toBe(false)
    findUnique.mockResolvedValue(null)
    expect((await previewRosterResponse(tok("confirm"), C, NOW)).ok).toBe(false)
  })

  it("rejects non-numeric assignment ids without a DB read", async () => {
    expect((await previewRosterResponse(tok("confirm", "abc"), C, NOW)).ok).toBe(false)
    expect(findUnique).not.toHaveBeenCalled()
  })

  it("rejects archived people and finished services", async () => {
    findUnique.mockResolvedValueOnce(row({ person: { archivedAt: new Date() } }))
    expect((await previewRosterResponse(tok("confirm"), C, NOW)).ok).toBe(false)
    const past = new Date(NOW - 1000)
    findUnique.mockResolvedValueOnce(row({ slot: { role: { name: "R" }, service: { title: "T", date: past, endsAt: past } } }))
    expect((await previewRosterResponse(tok("confirm"), C, NOW)).ok).toBe(false)
  })

  it("rate limits repeated failures per client", async () => {
    let last
    for (let i = 0; i < 31; i++) last = await previewRosterResponse("garbage", { ip: "9.9.9.9", key: "9.9.9.9" }, NOW)
    expect(last).toEqual({ ok: false, limited: true })
  })
})

describe("public path", () => {
  it("exposes only the token page", async () => {
    const { isPublicPath } = await import("@/lib/csp")
    expect(isPublicPath("/roster/respond/abc.def")).toBe(true)
    expect(isPublicPath("/roster/respond/abc")).toBe(false)
    expect(isPublicPath("/roster/respond")).toBe(false)
    expect(isPublicPath("/roster")).toBe(false)
    expect(isPublicPath(`/roster/respond/${"a".repeat(600)}.b`)).toBe(false)
  })
})

describe("applyRosterResponse", () => {
  it("confirms, stamps respondedAt and writes a null-actor audit row", async () => {
    findUnique.mockResolvedValue(row())
    const r = await applyRosterResponse(tok("confirm"), C, NOW)
    expect(r).toEqual({ ok: true, action: "confirm", changed: true })
    expect(rootUpdateMany).not.toHaveBeenCalled()
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 7, status: "PENDING", person: { archivedAt: null }, slot: { service: { endsAt: { gt: new Date(NOW) } } } },
      data: { status: "CONFIRMED", respondedAt: new Date(NOW) },
    })
    expect(logAuditTx).toHaveBeenCalledWith(tx, null, "ROSTER_ASSIGNMENT_CONFIRMED", "RosterAssignment", 7, { via: "token", from: "PENDING" }, "1.1.1.1")
  })

  it("never flips a DECLINED row back to CONFIRMED (write is limited to PENDING)", async () => {
    findUnique.mockResolvedValue(row({ status: "DECLINED" }))
    updateMany.mockResolvedValue({ count: 0 })
    const r = await applyRosterResponse(tok("confirm"), C, NOW)
    expect(r).toEqual({ ok: true, action: "confirm", changed: false })
    expect(updateMany.mock.calls[0][0]).toMatchObject({ where: { status: "PENDING" } })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("allows declining a CONFIRMED row and records the previous status", async () => {
    findUnique.mockResolvedValue(row({ status: "CONFIRMED" }))
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
    await applyRosterResponse(tok("decline"), C, NOW)
    expect(updateMany.mock.calls.map((c) => c[0].where.status)).toEqual(["PENDING", "CONFIRMED"])
    expect(logAuditTx).toHaveBeenCalledWith(tx, null, "ROSTER_ASSIGNMENT_DECLINED", "RosterAssignment", 7, { via: "token", from: "CONFIRMED" }, "1.1.1.1")
  })

  it("declines", async () => {
    findUnique.mockResolvedValue(row())
    const r = await applyRosterResponse(tok("decline"), C, NOW)
    expect(r).toEqual({ ok: true, action: "decline", changed: true })
    expect(logAuditTx).toHaveBeenCalledWith(tx, null, "ROSTER_ASSIGNMENT_DECLINED", "RosterAssignment", 7, { via: "token", from: "PENDING" }, "1.1.1.1")
  })

  it("is idempotent: a repeat tap changes nothing and writes no audit row", async () => {
    findUnique.mockResolvedValue(row({ status: "CONFIRMED" }))
    updateMany.mockResolvedValue({ count: 0 })
    const r = await applyRosterResponse(tok("confirm"), C, NOW)
    expect(r).toEqual({ ok: true, action: "confirm", changed: false })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("uses a write-time clock, not request-start nowMs, for the end guard and respondedAt", async () => {
    findUnique.mockResolvedValue(row())
    ;(Date.now as jest.Mock).mockReturnValue(NOW + 5_000)
    await applyRosterResponse(tok("confirm"), C, NOW)
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      where: { slot: { service: { endsAt: { gt: new Date(NOW + 5_000) } } } },
      data: { respondedAt: new Date(NOW + 5_000) },
    })
  })

  it("logs the real `from` when a concurrent PENDING -> CONFIRMED lands before the decline", async () => {
    findUnique.mockResolvedValue(row()) // resolve() saw PENDING
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }) // PENDING write misses, CONFIRMED matches
    const r = await applyRosterResponse(tok("decline"), C, NOW)
    expect(r).toEqual({ ok: true, action: "decline", changed: true })
    expect(rootUpdateMany).not.toHaveBeenCalled()
    expect(logAuditTx).toHaveBeenCalledTimes(1)
    expect(logAuditTx).toHaveBeenCalledWith(tx, null, "ROSTER_ASSIGNMENT_DECLINED", "RosterAssignment", 7, { via: "token", from: "CONFIRMED" }, "1.1.1.1")
  })

  it("rejects a service that ends between request-start nowMs and the write-time clock", async () => {
    const endsAt = new Date(NOW + 1_000)
    findUnique.mockResolvedValue(row({ slot: { role: { name: "R" }, service: { title: "T", date: endsAt, endsAt } } }))
    ;(Date.now as jest.Mock).mockReturnValue(NOW + 2_000)
    // Emulate the DB: the guard `endsAt > write time` fails, so nothing matches.
    updateMany.mockImplementation(async ({ where }) => ({ count: endsAt.getTime() > where.slot.service.endsAt.gt.getTime() ? 1 : 0 }))
    const r = await applyRosterResponse(tok("confirm"), C, NOW)
    expect(r).toEqual({ ok: true, action: "confirm", changed: false })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("never writes for an invalid token", async () => {
    const r = await applyRosterResponse("garbage", C, NOW)
    expect(r.ok).toBe(false)
    expect(updateMany).not.toHaveBeenCalled()
  })
})
