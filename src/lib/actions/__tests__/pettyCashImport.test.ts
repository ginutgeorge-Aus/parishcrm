/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { commitImport } from "@/lib/actions/pettyCashImport"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
// Value import of `Prisma` in pettyCashImport.ts loads the real generated client
// (cuid2 init) — stub the namespace so the suite doesn't pull it in.
jest.mock("@/lib/generated/prisma/client", () => ({
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/actor", () => ({ actorId: jest.fn(() => 1) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null),
  getAccountingLockDate: jest.fn(async () => null),
  isDateLocked: jest.fn(() => false),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    account: { findMany: jest.fn() },
    person: { findMany: jest.fn(), findFirst: jest.fn() },
    pettyCashSession: { findMany: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
    pettyCashReceipt: { findMany: jest.fn(), createManyAndReturn: jest.fn() },
    pettyCashExpense: { findMany: jest.fn(), createManyAndReturn: jest.fn() },
    transaction: { createMany: jest.fn() },
    // Backs getCashAccount(), resolved once per import batch. findFirst null +
    // upsert = the self-heal path that provisions the canonical Petty
    // Cash account when a fresh install has none.
    paymentAccount: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: 2, name: "Petty Cash", kind: "CASH", isDefault: false, isActive: true }),
    },
  },
}))

const mockAuth = auth as jest.Mock
const mockTransaction = prisma.$transaction as jest.Mock
const mockAccountFind = prisma.account.findMany as jest.Mock
const mockPersonFindMany = prisma.person.findMany as jest.Mock
const mockPersonFindFirst = prisma.person.findFirst as jest.Mock
const mockSessionFindMany = prisma.pettyCashSession.findMany as jest.Mock
const mockSessionUpdateMany = prisma.pettyCashSession.updateMany as jest.Mock
const mockReceiptFindMany = prisma.pettyCashReceipt.findMany as jest.Mock
const mockExpenseFindMany = prisma.pettyCashExpense.findMany as jest.Mock
const mockReceiptCreateMany = prisma.pettyCashReceipt.createManyAndReturn as jest.Mock
const mockExpenseCreateMany = prisma.pettyCashExpense.createManyAndReturn as jest.Mock
const mockTxCreateMany = prisma.transaction.createMany as jest.Mock

// One valid expense row dated 01/07/2026 → session title "01-JUL-2026"
// (sessionTitle() in pettyCashImport.ts, MONTH_ABBR uppercase).
const CSV = "date,type,account,payee_or_donor,amount,notes\n01/07/2026,expense,Office Supplies,Test Vendor,10.00,Test description\n"

function fd(fields: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(fields)) f.set(k, v)
  return f
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  mockTransaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma))
  mockAccountFind.mockResolvedValue([{ id: 1, name: "Office Supplies", type: "EXPENSE", isActive: true }])
  mockPersonFindMany.mockResolvedValue([])
  mockPersonFindFirst.mockResolvedValue({ id: 1 })
  mockReceiptFindMany.mockResolvedValue([])
  mockExpenseFindMany.mockResolvedValue([])
  // Pre-insert lock recheck — default to a winning match (still OPEN).
  mockSessionUpdateMany.mockResolvedValue({ count: 1 })
})

test("commitImport rejects a row whose date maps to a CLOSED session, and writes nothing", async () => {
  mockSessionFindMany.mockResolvedValue([{ id: 5, title: "01-JUL-2026", status: "CLOSED" }])

  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))

  expect(res).toHaveProperty("error")
  expect((res as { error: string }).error).toMatch(/is closed/)
  expect(mockReceiptCreateMany).not.toHaveBeenCalled()
  expect(mockExpenseCreateMany).not.toHaveBeenCalled()
  expect(mockTxCreateMany).not.toHaveBeenCalled()
})

test("commitImport answers a non-domain failure generically, never with raw driver text", async () => {
  mockSessionFindMany.mockResolvedValue([{ id: 5, title: "01-JUL-2026", status: "OPEN" }])
  mockReceiptCreateMany.mockRejectedValue(new Error('Invalid `prisma.pettyCashReceipt.createMany()` invocation: secret'))
  mockExpenseCreateMany.mockRejectedValue(new Error('Invalid `prisma.pettyCashExpense.createMany()` invocation: secret'))
  const spy = jest.spyOn(console, "error").mockImplementation(() => {})

  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))
  spy.mockRestore()

  expect(res).toEqual({ error: "Import failed" })
})

/** Arranges one OPEN session and a created expense row so commitImport reaches its audit write. */
function arrangeSuccessfulInsert() {
  mockSessionFindMany.mockResolvedValue([{ id: 5, title: "01-JUL-2026", status: "OPEN" }])
  mockExpenseCreateMany.mockResolvedValue([
    { id: 1, sessionId: 5, accountId: 1, date: new Date("2026-07-01T00:00:00Z"), amount: "10.00", payee: "enc:Test Vendor", notes: "enc:Test description" },
  ])
}

test("commitImport writes the PETTY_CASH_IMPORTED audit row on the transaction client", async () => {
  arrangeSuccessfulInsert()
  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))
  expect(res).toHaveProperty("success")
  expect(logAuditTx).toHaveBeenCalledWith(
    prisma,
    1,
    "PETTY_CASH_IMPORTED",
    "PettyCashSession",
    undefined,
    expect.objectContaining({ receipts: 0, expenses: 1, skipped: 0, custodianId: 1 }),
  )
})

test("commitImport reports AUDIT_FAILED_ERROR (not a raw failure) when the audit write fails", async () => {
  arrangeSuccessfulInsert()
  ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
  const spy = jest.spyOn(console, "error").mockImplementation(() => {})
  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))
  spy.mockRestore()
  expect(res).toEqual({ error: AUDIT_FAILED_ERROR })
})

test("commitImport maps a P2034 conflict (passed through by the guarded audit write) to the retry message", async () => {
  arrangeSuccessfulInsert()
  ;(logAuditTx as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))
  expect(res).toEqual({ error: expect.stringMatching(/try again/i) })
})

test("commitImport returns no success when a later batch write (ledger mirror insert) rejects", async () => {
  arrangeSuccessfulInsert()
  mockTxCreateMany.mockRejectedValueOnce(new Error("mirror insert down"))
  const spy = jest.spyOn(console, "error").mockImplementation(() => {})
  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))
  spy.mockRestore()
  expect(res).toEqual({ error: "Import failed" })
  expect(logAuditTx).not.toHaveBeenCalled()
})

test("commitImport re-checks the session's lock status right before the batched insert — a concurrent close after the initial read is still caught", async () => {
  // The initial read sees the session OPEN...
  mockSessionFindMany.mockResolvedValue([{ id: 5, title: "01-JUL-2026", status: "OPEN" }])
  // ...but a concurrent closeSession commits before this transaction's
  // pre-insert recheck runs, so the conditional updateMany matches no row.
  mockSessionUpdateMany.mockResolvedValue({ count: 0 })

  const res = await commitImport(fd({ custodianId: "1", csv: CSV }))

  expect(res).toHaveProperty("error")
  expect((res as { error: string }).error).toMatch(/is closed/)
  expect(mockExpenseCreateMany).not.toHaveBeenCalled()
  expect(mockTxCreateMany).not.toHaveBeenCalled()
})

// --- Transaction-capable fake: writes are staged and only "persist" when the
// $transaction callback resolves, so a throw at the audit write must leave
// nothing behind (session, receipt, expense or mirror rows).
const MIXED_CSV =
  "date,type,account,payee_or_donor,amount,notes\n" +
  "01/07/2026,receipt,Sunday Offertory,,122.00,\n" +
  "01/07/2026,expense,Office Supplies,Test Vendor,10.00,Test description\n"

/** Wires $transaction + write mocks to a staged store; returns the committed rows. */
function installTransactionalStore() {
  const empty = () => ({ sessions: [] as unknown[], receipts: [] as unknown[], expenses: [] as unknown[], mirrors: [] as unknown[] })
  const committed = empty()
  mockAccountFind.mockResolvedValue([
    { id: 1, name: "Office Supplies", type: "EXPENSE", isActive: true },
    { id: 2, name: "Sunday Offertory", type: "INCOME", isActive: true },
  ])
  mockSessionFindMany.mockResolvedValue([])
  mockTransaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
    const staged = empty()
    ;(prisma.pettyCashSession.upsert as jest.Mock).mockImplementation(async ({ create }: { create: object }) => {
      const s = { id: 100, status: "OPEN", ...create }
      staged.sessions.push(s)
      return s
    })
    mockReceiptCreateMany.mockImplementation(async ({ data }: { data: object[] }) => {
      const rows = data.map((d, i) => ({ id: i + 1, ...d }))
      staged.receipts.push(...rows)
      return rows
    })
    mockExpenseCreateMany.mockImplementation(async ({ data }: { data: object[] }) => {
      const rows = data.map((d, i) => ({ id: i + 1, ...d }))
      staged.expenses.push(...rows)
      return rows
    })
    mockTxCreateMany.mockImplementation(async ({ data }: { data: object[] }) => {
      staged.mirrors.push(...data)
      return { count: data.length }
    })
    const out = await fn(prisma)
    // Reached only when the callback did not throw — i.e. COMMIT.
    committed.sessions.push(...staged.sessions)
    committed.receipts.push(...staged.receipts)
    committed.expenses.push(...staged.expenses)
    committed.mirrors.push(...staged.mirrors)
    return out
  })
  return committed
}

test("commitImport (mixed receipt + expense) persists session, both entries and both mirrors on success", async () => {
  const committed = installTransactionalStore()
  const res = await commitImport(fd({ custodianId: "1", csv: MIXED_CSV }))
  expect(res).toHaveProperty("success")
  expect(committed.sessions).toHaveLength(1)
  expect(committed.receipts).toHaveLength(1)
  expect(committed.expenses).toHaveLength(1)
  expect(committed.mirrors).toHaveLength(2)
})

test("commitImport (mixed receipt + expense) persists nothing when the audit write fails", async () => {
  const committed = installTransactionalStore()
  ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
  const spy = jest.spyOn(console, "error").mockImplementation(() => {})
  const res = await commitImport(fd({ custodianId: "1", csv: MIXED_CSV }))
  spy.mockRestore()
  expect(res).toEqual({ error: AUDIT_FAILED_ERROR })
  // The inserts ran inside the transaction...
  expect(mockReceiptCreateMany).toHaveBeenCalledTimes(1)
  expect(mockExpenseCreateMany).toHaveBeenCalledTimes(1)
  // ...but none of it committed.
  expect(committed).toEqual({ sessions: [], receipts: [], expenses: [], mirrors: [] })
})
