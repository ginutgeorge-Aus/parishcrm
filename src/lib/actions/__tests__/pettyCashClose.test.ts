jest.mock("@/lib/featureFlags")
import { closeSession } from "@/lib/actions/pettyCashSession"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { logAuditTx } from "@/lib/audit"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
// Value import of `Prisma` in pettyCash.ts loads the real generated client
// (cuid2 init) — stub the namespace so the suite doesn't pull it in.
jest.mock("@/lib/generated/prisma/client", () => ({
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/actor", () => ({ actorId: jest.fn(() => 1) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    pettyCashSession: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    // No auto-opened successor: backs the AUD-3-04 roll-forward lookup.
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    // The close re-reads the session inside the tx (AUD-3-04), so the tx client
    // exposes the same findUnique/findMany mocks.
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => {
      const s = jest.requireMock("@/lib/prisma").prisma.pettyCashSession
      const a = jest.requireMock("@/lib/prisma").prisma.auditLog
      return fn({ pettyCashSession: { updateMany: s.updateMany, update: s.update, findUnique: s.findUnique, findMany: s.findMany }, auditLog: a, __isTx: true })
    }),
  },
}))

const mockAuth = auth as jest.Mock
const mockFind = prisma.pettyCashSession.findUnique as jest.Mock
const mockUpdate = prisma.pettyCashSession.updateMany as jest.Mock
const mockAudit = logAuditTx as jest.Mock

// system balance = 100.00 (opening 100, no entries)
function openSession(overrides = {}) {
  return {
    id: 1,
    title: "05-JAN-2020",
    status: "OPEN",
    openingBalance: "100.00",
    receipts: [],
    expenses: [],
    transfers: [],
    ...overrides,
  }
}
function fd(fields: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(fields)) f.set(k, v)
  return f
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  mockUpdate.mockResolvedValue({ count: 1 })
})

test("unauthorized role rejected", async () => {
  mockAuth.mockResolvedValue({ user: { id: "1", role: "VIEWER" } })
  const res = await closeSession(1, undefined, fd({}))
  expect(res).toEqual({ error: "Unauthorized" })
  expect(mockUpdate).not.toHaveBeenCalled()
})

test("blank counted cash closes with null count + null variance", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ countedCash: null, closingVariance: null }),
    })
  )
})

test("count-less close still writes an audit record with counted:false", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(mockAudit).toHaveBeenCalledWith(
    expect.objectContaining({ __isTx: true }),
    1,
    "PETTY_CASH_SESSION_CLOSED",
    "PettyCashSession",
    1,
    expect.objectContaining({ counted: false, countedCash: null, variance: null })
  )
})

test("counted close audits counted:true with the count + variance", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ countedCash: "100.00" }))
  expect(mockAudit).toHaveBeenCalledWith(
    expect.objectContaining({ __isTx: true }),
    1,
    "PETTY_CASH_SESSION_CLOSED",
    "PettyCashSession",
    1,
    expect.objectContaining({ counted: true, countedCash: "100.00", variance: "0.00" })
  )
})

test("counted equals system → variance 0.00 stored, no note needed", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ countedCash: "100.00" }))
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ countedCash: "100.00", closingVariance: "0.00" }),
    })
  )
})

test("counted differs + blank note → error, not persisted", async () => {
  mockFind.mockResolvedValue(openSession())
  const res = await closeSession(1, undefined, fd({ countedCash: "95.00" }))
  expect(res?.error).toMatch(/variance/i)
  expect(mockUpdate).not.toHaveBeenCalled()
})

test("counted short + note → variance negative stored", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ countedCash: "95.00", notes: "coin lost" }))
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ countedCash: "95.00", closingVariance: "-5.00" }),
    })
  )
})

test("counted over + note → variance positive stored", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ countedCash: "103.50", notes: "extra float" }))
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ countedCash: "103.50", closingVariance: "3.50" }),
    })
  )
})

test("counted with >2dp rejected", async () => {
  mockFind.mockResolvedValue(openSession())
  const res = await closeSession(1, undefined, fd({ countedCash: "100.005" }))
  expect(res?.error).toBeTruthy()
  expect(mockUpdate).not.toHaveBeenCalled()
})

test("negative counted rejected", async () => {
  mockFind.mockResolvedValue(openSession())
  const res = await closeSession(1, undefined, fd({ countedCash: "-1.00" }))
  expect(res?.error).toBeTruthy()
  expect(mockUpdate).not.toHaveBeenCalled()
})

test("already-closed session rejected", async () => {
  mockFind.mockResolvedValue(openSession({ status: "CLOSED" }))
  const res = await closeSession(1, undefined, fd({}))
  expect(res).toEqual({ error: "Session already closed" })
})

/** AUD-3-04: closing an auto-opened session while its source session is still OPEN must be refused. */
test("close refused while the AUTO_OPENED source session is still OPEN", async () => {
  const auditFind = prisma.auditLog.findFirst as jest.Mock
  auditFind.mockResolvedValueOnce({ metadata: { carriedFromSessionId: 7 } })
  mockFind.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === 7 ? { title: "29-DEC-2019", status: "OPEN" } : openSession({ id: 1 })
  )
  const res = await closeSession(1, undefined, fd({}))
  expect(res).toEqual({ error: expect.stringContaining("Close the earlier session (29-DEC-2019) first") })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockAudit).not.toHaveBeenCalled()
})

test("close allowed once the AUTO_OPENED source session is CLOSED", async () => {
  const auditFind = prisma.auditLog.findFirst as jest.Mock
  auditFind.mockResolvedValueOnce({ metadata: { carriedFromSessionId: 7 } })
  mockFind.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === 7 ? { title: "29-DEC-2019", status: "CLOSED" } : openSession({ id: 1 })
  )
  await closeSession(1, undefined, fd({}))
  expect(mockUpdate).toHaveBeenCalled()
})

test("closes via a conditional OPEN-only update", async () => {
  mockFind.mockResolvedValue(openSession())
  await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 1, status: "OPEN" } })
  )
})

test("roll-forward reads only OPEN sessions newer than the closing one", async () => {
  mockFind.mockResolvedValue(openSession({ id: 5 }))
  await closeSession(5, undefined, fd({}))
  expect(prisma.pettyCashSession.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { status: "OPEN", id: { gt: 5 } } })
  )
})

/** Behaviour: findMany honours the `id > closing.id` filter, so a lower-id OPEN session is never rolled into. */
test("roll-forward ignores a lower-id OPEN session even when it has matching provenance", async () => {
  const sessions = [{ id: 3, status: "OPEN" }, { id: 9, status: "OPEN" }]
  const findMany = prisma.pettyCashSession.findMany as jest.Mock
  findMany.mockImplementationOnce(async ({ where }: { where: { status: string; id: { gt: number } } }) =>
    sessions.filter((s) => s.status === where.status && s.id > where.id.gt).map((s) => ({ id: s.id }))
  )
  const auditMany = jest.fn(async ({ where }: { where: { resourceId: { in: number[] } } }) =>
    [3, 9].filter((id) => where.resourceId.in.includes(id)).map((id) => ({ resourceId: id, metadata: { carriedFromSessionId: 5 } }))
  )
  ;(prisma.auditLog as unknown as { findMany: jest.Mock }).findMany = auditMany
  mockFind.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === 9 ? { status: "OPEN", openingBalance: "40.00" } : openSession({ id: 5 })
  )
  mockUpdate.mockResolvedValue({ count: 1 })
  const sessionUpdate = prisma.pettyCashSession.update as jest.Mock
  try {
    await closeSession(5, undefined, fd({}))
  expect(auditMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ resourceId: { in: [9] } }) }))
  expect(sessionUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 9 } }))
  } finally {
    delete (prisma.auditLog as unknown as { findMany?: jest.Mock }).findMany
  }
})

test("concurrent close losing the race is rejected without an audit", async () => {
  // Both closers read OPEN, but the conditional updateMany matches no row for
  // the loser — it must not overwrite the winner's audited close.
  mockFind.mockResolvedValue(openSession())
  mockUpdate.mockResolvedValue({ count: 0 })
  const res = await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(res).toEqual({ error: "Session already closed" })
  expect(mockAudit).not.toHaveBeenCalled()
})

test("a failed audit write rolls back and returns the audit-failed error, not a 500", async () => {
  mockFind.mockResolvedValue(openSession())
  mockAudit.mockRejectedValueOnce(new Error("audit down"))
  const res = await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(res).toEqual({ error: expect.stringMatching(/audit log/i) })
})

test("a serialization conflict (P2034) returns a retry error, not a 500", async () => {
  mockFind.mockResolvedValue(openSession())
  // serializableWrite retries P2034, so every attempt must conflict to surface the error.
  const tx = prisma.$transaction as jest.Mock
  for (let i = 0; i < 3; i++) tx.mockRejectedValueOnce({ code: "P2034" })
  const res = await closeSession(1, undefined, fd({ notes: "handover" }))
  expect(res).toEqual({ error: expect.stringMatching(/try again/i) })
})
