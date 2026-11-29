/** @jest-environment node */

jest.mock("@/lib/featureFlags")
import { createTransaction, updateTransaction } from "../transaction"
import { toggleReconciled, reconcileMany } from "../transactionReconcile"
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("REDIRECT")
  }),
}))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null), assertUnlocked: jest.fn().mockResolvedValue(null) }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    account: { findUnique: jest.fn() },
    fund: { findUnique: jest.fn() },
    family: { findUnique: jest.fn() },
    person: { findUnique: jest.fn() },
    paymentAccount: { findUnique: jest.fn() },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    transaction: { findMany: jest.fn(), create: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  }
  // Interactive transaction: run the callback against the same mocked client.
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma))
  return { prisma }
})

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { assertUnlocked } from "@/lib/accountingLock"
import { logAudit, logAuditTx } from "@/lib/audit"
const mockAuth = auth as jest.Mock
const mockAssertUnlocked = assertUnlocked as jest.Mock
const mockLogAudit = logAudit as jest.Mock
const mockLogAuditTx = logAuditTx as jest.Mock

function fd(o: Record<string, string>) {
  const f = new FormData()
  for (const k in o) f.set(k, o[k])
  return f
}

// A valid INCOME transaction form. Override individual fields per test.
function validForm(over: Record<string, string> = {}) {
  return fd({
    date: "2026-07-05",
    description: "Sunday offering",
    accountId: "2",
    type: "INCOME",
    amount: "100.00",
    paymentAccountId: "1",
    ...over,
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  ;(prisma.account.findUnique as jest.Mock).mockResolvedValue({ type: "INCOME", isActive: true, name: "Offering" })
  ;(prisma.paymentAccount.findUnique as jest.Mock).mockResolvedValue({ kind: "BANK", isActive: true })
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({ id: 7 })
  ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.transaction.create as jest.Mock).mockResolvedValue({ id: 1 })
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({
    id: 1,
    date: new Date("2026-07-01T00:00:00.000Z"),
    reconciled: false,
    pettyCashReceiptId: null,
    pettyCashExpenseId: null,
    pettyCashTransferId: null,
    paymentAccountId: 1,
  })
  ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.transaction.update as jest.Mock).mockResolvedValue({ id: 1 })
})

test("rejects a non-accounting role", async () => {
  mockAuth.mockResolvedValue({ user: { role: "VIEWER", id: "1" } })
  const r = await createTransaction(undefined, validForm())
  expect(r).toEqual({ error: "Unauthorized" })
})

// Bug #1: amount has no magnitude bound, so a value that overflows the
// Decimal(10,2) column (max 99,999,999.99) reaches Prisma and 500s. The 15-char
// length cap does not catch it. Mirrors reconciliation.ts's "Amount too large".
test("rejects an amount that overflows the Decimal(10,2) column", async () => {
  const r = await createTransaction(undefined, validForm({ amount: "100000000.00" }))
  expect(r).toEqual({ error: "Amount too large" })
  expect(prisma.transaction.create).not.toHaveBeenCalled()
})

test("accepts the largest in-range amount", async () => {
  await expect(createTransaction(undefined, validForm({ amount: "99999999.99" }))).rejects.toThrow("REDIRECT")
  expect(prisma.transaction.create).toHaveBeenCalled()
})

test("derives isGiving from familyId, never from input", async () => {
  await expect(createTransaction(undefined, validForm({ familyId: "7" }))).rejects.toThrow("REDIRECT")
  expect((prisma.transaction.create as jest.Mock).mock.calls[0][0].data).toMatchObject({ isGiving: true, familyId: 7 })
})

test("isGiving is false with no family", async () => {
  await expect(createTransaction(undefined, validForm())).rejects.toThrow("REDIRECT")
  expect((prisma.transaction.create as jest.Mock).mock.calls[0][0].data).toMatchObject({ isGiving: false })
})

test("encrypts the description on write", async () => {
  await expect(createTransaction(undefined, validForm({ description: "Tithe" }))).rejects.toThrow("REDIRECT")
  expect((prisma.transaction.create as jest.Mock).mock.calls[0][0].data.description).toBe("enc:Tithe")
})

test("never persists the confirmDuplicate form flag", async () => {
  await expect(createTransaction(undefined, validForm({ confirmDuplicate: "true" }))).rejects.toThrow("REDIRECT")
  const data = (prisma.transaction.create as jest.Mock).mock.calls[0][0].data
  expect(data).not.toHaveProperty("confirmDuplicate")
  // confirmDuplicate bypasses the duplicate scan entirely.
  expect(prisma.transaction.findMany).not.toHaveBeenCalled()
})

test("warns on a likely duplicate instead of posting", async () => {
  ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([{ description: "enc:Sunday offering" }])
  const r = await createTransaction(undefined, validForm())
  expect(r).toMatchObject({ duplicateWarning: true })
  expect(prisma.transaction.create).not.toHaveBeenCalled()
})

// --- updateTransaction guards ---

test("updateTransaction rejects editing a reconciled row", async () => {
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({
    id: 1,
    date: new Date("2026-07-01T00:00:00.000Z"),
    reconciled: true,
    pettyCashReceiptId: null,
    pettyCashExpenseId: null,
    pettyCashTransferId: null,
    paymentAccountId: 1,
  })
  const r = await updateTransaction(1, undefined, validForm())
  expect(r).toEqual({
    error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before editing.",
  })
  expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
})

test("updateTransaction rejects editing a petty-cash-linked row", async () => {
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({
    id: 1,
    date: new Date("2026-07-01T00:00:00.000Z"),
    reconciled: false,
    pettyCashReceiptId: null,
    pettyCashExpenseId: 5,
    pettyCashTransferId: null,
    paymentAccountId: 1,
  })
  const r = await updateTransaction(1, undefined, validForm())
  expect(r).toEqual({
    error: "Petty cash transactions cannot be edited here — edit via the petty cash session",
  })
  expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
})

test("updateTransaction rejects when the row's stored date is in a locked period", async () => {
  mockAssertUnlocked.mockResolvedValueOnce(
    "This date is in a locked accounting period (on or before 2026-06-30)."
  )
  const r = await updateTransaction(1, undefined, validForm())
  expect(r).toEqual({ error: "This date is in a locked accounting period (on or before 2026-06-30)." })
  expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
  // Only the stored-date check ran before the early return.
  expect(mockAssertUnlocked).toHaveBeenCalledTimes(1)
})

test("updateTransaction rejects when the submitted (re-dated) date is in a locked period", async () => {
  mockAssertUnlocked
    .mockResolvedValueOnce(null) // stored date passes
    .mockResolvedValueOnce("This date is in a locked accounting period (on or before 2026-07-31).")
  const r = await updateTransaction(1, undefined, validForm({ date: "2026-08-01" }))
  expect(r).toEqual({ error: "This date is in a locked accounting period (on or before 2026-07-31)." })
  expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
  expect(mockAssertUnlocked).toHaveBeenCalledTimes(2)
})

describe("updateTransaction on an invoice payment", () => {
  const linked = {
    id: 1, date: new Date("2026-07-05T00:00:00.000Z"), reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null,
    pettyCashTransferId: null, invoiceId: 11, amount: { toString: () => "100.00" }, type: "INCOME", accountId: 2, fundId: null,
  }
  const LINKED = "This transaction is the payment for an invoice. Unmark the invoice as paid first, then change or delete it."
  beforeEach(() => (prisma.transaction.findUnique as jest.Mock).mockResolvedValue(linked))
  it.each([
    ["amount", { amount: "90.00" }],
    ["date", { date: "2026-07-06" }],
    ["type", { type: "EXPENSE" }],
    ["account", { accountId: "3" }],
    ["fund", { fundId: "4" }],
  ])("blocks changing the %s", async (_f, over) => {
    ;(prisma.account.findUnique as jest.Mock).mockResolvedValue({ type: "type" in over ? over.type : "INCOME", isActive: true, name: "X" })
    ;(prisma.fund.findUnique as jest.Mock).mockResolvedValue({ id: 4, isActive: true })
    expect(await updateTransaction(1, undefined, validForm(over))).toEqual({ error: LINKED })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  })
  it("pins an edit of a linked row to its invoiceId (an unlink in between conflicts)", async () => {
    await expect(updateTransaction(1, undefined, validForm({ description: "Hall hire, Oct" }))).rejects.toThrow("REDIRECT")
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, invoiceId: 11, reconciled: false } }))
  })
  it("allows a description-only edit", async () => {
    await expect(updateTransaction(1, undefined, validForm({ description: "Hall hire, Oct" }))).rejects.toThrow("REDIRECT")
    expect(prisma.transaction.updateMany).toHaveBeenCalled()
  })
})

test("updateTransaction redirects back to the filtered list it was opened from (sanitised)", async () => {
  const { redirect } = jest.requireMock("next/navigation") as { redirect: jest.Mock }
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({
    id: 1, date: new Date("2026-07-05T00:00:00.000Z"), reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null,
    pettyCashTransferId: null, invoiceId: null, amount: { toString: () => "100.00" }, type: "INCOME", accountId: 2, fundId: null,
  })
  ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  await expect(
    updateTransaction(1, undefined, validForm({ back: "from=2026-07-01&to=2026-07-31&next=//evil.example" }))
  ).rejects.toThrow("REDIRECT")
  expect(redirect).toHaveBeenCalledWith("/accounting/transactions?from=2026-07-01&to=2026-07-31")
})

test("updateTransaction returns a concurrency error when the optimistic update matches 0 rows", async () => {
  ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
  const r = await updateTransaction(1, undefined, validForm())
  expect(r).toEqual({
    error: "This transaction was changed by someone else since you opened it. Reload the page and reapply your edit.",
  })
  expect(mockLogAuditTx).not.toHaveBeenCalled()
})

// #291: the account-type check and the write share one Serializable transaction, so a concurrent
// updateAccount retype (Serializable, counts transactions) can't commit between them.
describe("account check serialized with the write", () => {
  const p2034 = Object.assign(new Error("write conflict"), { code: "P2034" })
  const p2003 = Object.assign(new Error("fk violation"), { code: "P2003" })
  const BUSY = { error: "Couldn't save the transaction. Try again." }
  const GONE = { error: "A fund, payment account, family or person on this transaction was just removed. Reload and try again." }
  const txMock = () => prisma.$transaction as unknown as jest.Mock

  it("createTransaction re-checks the account inside a Serializable transaction", async () => {
    // Pre-check sees INCOME; by the time the transaction runs the account was retyped.
    ;(prisma.account.findUnique as jest.Mock)
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce({ type: "EXPENSE", isActive: true, name: "Offering" })
    expect(await createTransaction(undefined, validForm())).toEqual({ error: "Invalid category" })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
    expect(txMock()).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
  })

  it("createTransaction retries a serialization conflict and succeeds", async () => {
    txMock().mockRejectedValueOnce(p2034)
    await expect(createTransaction(undefined, validForm())).rejects.toThrow("REDIRECT")
    expect(txMock()).toHaveBeenCalledTimes(2)
    expect(prisma.transaction.create).toHaveBeenCalledTimes(1)
  })

  it("createTransaction's retry re-validates the account against the committed state", async () => {
    // Attempt 1 runs the body (account still INCOME), then loses the conflict; attempt 2 sees the retype.
    ;(prisma.account.findUnique as jest.Mock)
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce({ type: "EXPENSE", isActive: true, name: "Offering" })
    txMock().mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
      await fn(prisma)
      throw p2034
    })
    expect(await createTransaction(undefined, validForm())).toEqual({ error: "Invalid category" })
    expect(txMock()).toHaveBeenCalledTimes(2)
  })

  it("createTransaction retries one FK violation (deleted account) and re-validates", async () => {
    ;(prisma.account.findUnique as jest.Mock)
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce(null)
    txMock().mockRejectedValueOnce(p2003)
    expect(await createTransaction(undefined, validForm())).toEqual({ error: "Invalid category" })
    expect(txMock()).toHaveBeenCalledTimes(2)
  })

  it("createTransaction reports a vanished non-account reference instead of retrying forever", async () => {
    txMock().mockRejectedValueOnce(p2003).mockRejectedValueOnce(p2003)
    expect(await createTransaction(undefined, validForm())).toEqual(GONE)
    expect(txMock()).toHaveBeenCalledTimes(2)
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("createTransaction gives up after repeated conflicts with a retry message", async () => {
    txMock().mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034)
    expect(await createTransaction(undefined, validForm())).toEqual(BUSY)
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("createTransaction rethrows unrelated errors", async () => {
    txMock().mockRejectedValueOnce(new Error("boom"))
    await expect(createTransaction(undefined, validForm())).rejects.toThrow("boom")
  })

  it("updateTransaction re-checks the account inside a Serializable transaction", async () => {
    ;(prisma.account.findUnique as jest.Mock)
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce({ type: "EXPENSE", isActive: true, name: "Offering" })
    expect(await updateTransaction(1, undefined, validForm())).toEqual({ error: "Invalid category" })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(txMock()).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
  })

  it("updateTransaction gives up after repeated conflicts with a retry message", async () => {
    txMock().mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034)
    expect(await updateTransaction(1, undefined, validForm())).toEqual(BUSY)
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("updateTransaction retries one FK violation (deleted account) and re-validates", async () => {
    ;(prisma.account.findUnique as jest.Mock)
      .mockResolvedValueOnce({ type: "INCOME", isActive: true, name: "Offering" })
      .mockResolvedValueOnce(null)
    txMock().mockRejectedValueOnce(p2003)
    expect(await updateTransaction(1, undefined, validForm())).toEqual({ error: "Invalid category" })
    expect(txMock()).toHaveBeenCalledTimes(2)
  })

  it("updateTransaction reports a vanished non-account reference instead of retrying forever", async () => {
    txMock().mockRejectedValueOnce(p2003).mockRejectedValueOnce(p2003)
    expect(await updateTransaction(1, undefined, validForm())).toEqual(GONE)
    expect(txMock()).toHaveBeenCalledTimes(2)
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })
})

// #334: the audit row commits with the write — written on the tx client, so a failed
// audit insert rolls the transaction back instead of leaving an unaudited change.
describe("audit row written inside the transaction", () => {
  const audit = { amount: "100.00", type: "INCOME", accountId: 2 }
  // A client distinct from `prisma` (same mocked delegates), so the assertions can only
  // pass when the audit runs inside the $transaction callback on its tx client.
  const tx = { ...prisma }
  const runInTx = () =>
    (prisma.$transaction as unknown as jest.Mock).mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx))

  it("createTransaction audits via logAuditTx on the tx client", async () => {
    runInTx()
    await expect(createTransaction(undefined, validForm())).rejects.toThrow("REDIRECT")
    expect(mockLogAuditTx).toHaveBeenCalledWith(tx, 1, "TRANSACTION_CREATED", "Transaction", 1, audit)
    expect(mockLogAuditTx.mock.calls[0][0]).not.toBe(prisma)
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("updateTransaction audits via logAuditTx on the tx client", async () => {
    runInTx()
    await expect(updateTransaction(1, undefined, validForm())).rejects.toThrow("REDIRECT")
    expect(mockLogAuditTx).toHaveBeenCalledWith(tx, 1, "TRANSACTION_UPDATED", "Transaction", 1, audit)
    expect(mockLogAuditTx.mock.calls[0][0]).not.toBe(prisma)
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("createTransaction propagates an audit insert failure out of the transaction", async () => {
    runInTx()
    mockLogAuditTx.mockRejectedValueOnce(new Error("audit down"))
    await expect(createTransaction(undefined, validForm())).rejects.toThrow("audit down")
  })
})

// --- toggleReconciled / reconcileMany IDOR guard ---
// Both live in transaction.ts (not reconciliation.ts, despite the name).

test("toggleReconciled rejects a crafted id whose paymentAccountId doesn't match the expected account", async () => {
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({
    id: 1,
    date: new Date("2026-07-01T00:00:00.000Z"),
    reconciled: false,
    paymentAccountId: 2,
  })
  const r = await toggleReconciled(1, 1)
  expect(r).toEqual({ error: "Not found" })
  expect(prisma.transaction.update).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
})

test("reconcileMany rejects the whole batch when one selected id belongs to a different account, flips zero rows", async () => {
  ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([
    { id: 1, date: new Date("2026-07-01T00:00:00.000Z"), paymentAccountId: 1, reconciled: false },
    { id: 2, date: new Date("2026-07-02T00:00:00.000Z"), paymentAccountId: 2, reconciled: false },
  ])
  const r = await reconcileMany([1, 2], 1)
  expect(r).toEqual({ error: "Not found" })
  expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  expect(mockLogAudit).not.toHaveBeenCalled()
})
