/** @jest-environment node */

jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    transaction: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    account: {
      findUnique: jest.fn(),
    },
    paymentAccount: {
      findUnique: jest.fn(),
    },
    family: {
      findUnique: jest.fn(),
    },
    person: {
      findUnique: jest.fn(),
    },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    pettyCashTransfer: {
      updateMany: jest.fn(),
    },
  }
  // Interactive transaction: run the callback against the same mocked client.
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) =>
    fn(Object.assign(Object.create(prisma), { __isTx: true })))
  return { prisma, Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } }
})
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => {
    if (v.includes("CORRUPT")) throw new Error("Decryption failed: unknown key id")
    return v.replace(/^enc:/, "")
  }),
  // Mirrors the real safeDecrypt contract (crypto-core.ts): never throws,
  // returns a sentinel placeholder on failure instead.
  safeDecrypt: jest.fn((v: string) => {
    if (v.includes("CORRUPT")) return "[decryption error]"
    return v.replace(/^enc:/, "")
  }),
}))

jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(null), logAuditTx: jest.fn().mockResolvedValue(null) }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null), assertUnlocked: jest.fn().mockResolvedValue(null) }))

import { auth } from "@/auth"
import { logAudit, logAuditTx } from "@/lib/audit"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { createTransaction, updateTransaction, deleteTransaction, reverseTransaction } from "@/lib/actions/transaction"
import { toggleReconciled, reconcileMany } from "@/lib/actions/transactionReconcile"
import { encrypt } from "@/lib/crypto"
import { assertUnlocked, assertUnlockedTx } from "@/lib/accountingLock"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"

const mockSession = auth as jest.Mock
const mockCreate = prisma.transaction.create as jest.Mock
const mockUpdate = prisma.transaction.update as jest.Mock
const mockDelete = prisma.transaction.deleteMany as jest.Mock
const mockFindUnique = prisma.transaction.findUnique as jest.Mock
const mockFindMany = prisma.transaction.findMany as jest.Mock
const mockUpdateMany = prisma.transaction.updateMany as jest.Mock
const mockAccountFindUnique = prisma.account.findUnique as jest.Mock
const mockPaymentAccountFindUnique = prisma.paymentAccount.findUnique as jest.Mock
const mockFamilyFindUnique = prisma.family.findUnique as jest.Mock
const mockPersonFindUnique = prisma.person.findUnique as jest.Mock
const mockRevalidate = revalidatePath as jest.Mock
const mockRedirect = redirect as unknown as jest.Mock
const mockLogAudit = logAudit as jest.Mock
const mockLogAuditTx = logAuditTx as jest.Mock
const mockAssertUnlocked = assertUnlocked as jest.Mock

function fd(fields: Record<string, string>) {
  const f = new FormData()
  Object.entries(fields).forEach(([k, v]) => f.set(k, v))
  return f
}

const validTx = {
  date: "2026-05-17",
  description: "Sunday offering",
  accountId: "4001",
  type: "INCOME",
  amount: "500",
  paymentAccountId: "1",
}

beforeEach(() => {
  jest.clearAllMocks()
  // createTransaction reads the created row's id for audit logging
  mockCreate.mockResolvedValue({ id: 1 })
  mockDelete.mockResolvedValue({ count: 1 })
  // No likely-duplicate candidates by default — individual tests
  // override this to simulate a matching prior transaction.
  mockFindMany.mockResolvedValue([])
  // Default payment account: an active BANK-kind account, matching validTx's
  // paymentAccountId. Individual tests override to test the CASH-kind guard.
  mockPaymentAccountFindUnique.mockResolvedValue({ kind: "BANK", isActive: true })
})

// --- createTransaction ---
describe("createTransaction", () => {
  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("blocks VIEWER role", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks AUDITOR role", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "AUDITOR" } })
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("allows PASTOR role", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd(validTx))
    expect(mockCreate).toHaveBeenCalled()
  })

  it("returns validation error for missing description", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await createTransaction(undefined, fd({ ...validTx, description: "" }))
    expect(result).toEqual({ error: "Description is required" })
  })

  it("rejects a CASH-kind payment account — mirrored rows come only from petty-cash actions", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockPaymentAccountFindUnique.mockResolvedValue({ kind: "CASH", isActive: true })
    const result = await createTransaction(undefined, fd({ ...validTx, paymentAccountId: "3" }))
    expect(result).toEqual({ error: "Invalid payment account" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("returns validation error for zero amount", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await createTransaction(undefined, fd({ ...validTx, amount: "0" }))
    expect(result).toEqual({ error: "Amount must be positive" })
  })

  it("rejects a malformed date instead of forwarding Invalid Date to Prisma", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    const result = await createTransaction(undefined, fd({ ...validTx, date: "not-a-date" }))
    expect(result).toEqual({ error: "Invalid date" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an out-of-range date string", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    const result = await createTransaction(undefined, fd({ ...validTx, date: "2026-99-01" }))
    expect(result).toEqual({ error: "Invalid date" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an amount with more than 2 decimal places", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    const result = await createTransaction(undefined, fd({ ...validTx, amount: "10.999" }))
    expect(result).toEqual({ error: "Amount must be positive" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects a negative amount", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    const result = await createTransaction(undefined, fd({ ...validTx, amount: "-10.00" }))
    expect(result).toEqual({ error: "Amount must be positive" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("passes the amount to the Decimal column as a string, not a float", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd({ ...validTx, amount: "10.99" }))
    const arg = mockCreate.mock.calls[0][0]
    expect(arg.data.amount).toBe("10.99")
    expect(typeof arg.data.amount).toBe("string")
  })

  it("sets isGiving=true when familyId provided", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3 })
    await createTransaction(undefined, fd({ ...validTx, familyId: "3" }))
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isGiving: true, familyId: 3 }),
    })
  })

  it("rejects a non-existent familyId", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue(null)
    const result = await createTransaction(undefined, fd({ ...validTx, familyId: "999" }))
    expect(result).toEqual({ error: "Invalid family" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an archived family on create (AUD-3-09)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3, archivedAt: new Date() })
    const result = await createTransaction(undefined, fd({ ...validTx, familyId: "3" }))
    expect(result).toEqual({ error: "Invalid family" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an archived person on create (AUD-3-09)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3, archivedAt: null })
    mockPersonFindUnique.mockResolvedValue({ id: 9, familyId: 3, archivedAt: new Date() })
    const result = await createTransaction(undefined, fd({ ...validTx, familyId: "3", personId: "9" }))
    expect(result).toEqual({ error: "Invalid person" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects a non-existent personId", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3 })
    mockPersonFindUnique.mockResolvedValue(null)
    const result = await createTransaction(undefined, fd({ ...validTx, familyId: "3", personId: "999" }))
    expect(result).toEqual({ error: "Invalid person" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects a person belonging to a different family", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3 })
    mockPersonFindUnique.mockResolvedValue({ id: 5, familyId: 7 })
    const result = await createTransaction(undefined, fd({ ...validTx, familyId: "3", personId: "5" }))
    expect(result).toEqual({ error: "Person does not belong to the selected family" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("accepts a person belonging to the selected family", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 3 })
    mockPersonFindUnique.mockResolvedValue({ id: 5, familyId: 3 })
    await createTransaction(undefined, fd({ ...validTx, familyId: "3", personId: "5" }))
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ familyId: 3, personId: 5, isGiving: true }),
    })
  })

  it("sets isGiving=false and familyId=null when no familyId", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd(validTx))
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isGiving: false, familyId: null, personId: null }),
    })
  })

  it("encrypts description before storing", async () => {
    const mockEncrypt = encrypt as jest.Mock
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd(validTx))
    expect(mockEncrypt).toHaveBeenCalledWith("Sunday offering")
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ description: "enc:Sunday offering" }),
    })
  })

  it("redirects to /accounting/transactions on success", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd(validTx))
    expect(mockRedirect).toHaveBeenCalledWith("/accounting/transactions")
  })

  it("revalidates both accounting paths", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd(validTx))
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting")
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting/transactions")
  })

  it("rejects a non-existent accountId", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockAccountFindUnique.mockResolvedValue(null)
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: "Invalid category" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an account whose type does not match the transaction type", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockAccountFindUnique.mockResolvedValue({ type: "EXPENSE", isActive: true })
    const result = await createTransaction(undefined, fd(validTx)) // validTx.type === "INCOME"
    expect(result).toEqual({ error: "Invalid category" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an inactive account", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: false })
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: "Invalid category" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  // reconciling must only ever happen via toggleReconciled/reconcileMany,
  // never via a plain create/update write — a "reconciled" form field must
  // never reach the Prisma call.
  it("never spreads a submitted reconciled=on into the Prisma create", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    await createTransaction(undefined, fd({ ...validTx, reconciled: "on" }))
    const arg = mockCreate.mock.calls[0][0]
    expect(arg.data.reconciled).toBeUndefined()
  })

  it("audit-logs TRANSACTION_CREATED", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockCreate.mockResolvedValue({ id: 11 })
    await createTransaction(undefined, fd(validTx))
    expect(mockLogAuditTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), 7, "TRANSACTION_CREATED", "Transaction", 11, {
      amount: "500",
      type: "INCOME",
      accountId: 4001,
    })
  })
})

// --- createTransaction duplicate detection ---
describe("createTransaction duplicate detection", () => {
  beforeEach(() => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
  })

  it("blocks an exact duplicate (same date+amount+account+description) without confirmation", async () => {
    mockFindMany.mockResolvedValue([{ description: "enc:Sunday offering" }])
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({
      error: expect.stringMatching(/duplicate/i),
      duplicateWarning: true,
    })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("queries candidates scoped to date+amount+accountId+paymentAccount+familyId, capped", async () => {
    await createTransaction(undefined, fd(validTx))
    expect(mockFindMany).toHaveBeenCalledWith({
      where: {
        date: new Date(validTx.date),
        amount: validTx.amount,
        accountId: Number(validTx.accountId),
        paymentAccountId: Number(validTx.paymentAccountId),
        familyId: null,
      },
      select: { description: true },
      take: 20,
    })
  })

  it("scopes the candidate query to the submitted familyId", async () => {
    mockFamilyFindUnique.mockResolvedValue({ id: 3 })
    await createTransaction(undefined, fd({ ...validTx, familyId: "3" }))
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ familyId: 3 }) })
    )
  })

  it("posts when a candidate exists but confirmDuplicate is set", async () => {
    mockFindMany.mockResolvedValue([{ description: "enc:Sunday offering" }])
    await createTransaction(undefined, fd({ ...validTx, confirmDuplicate: "true" }))
    expect(mockCreate).toHaveBeenCalled()
    const arg = mockCreate.mock.calls[0][0]
    // confirmDuplicate is a form-only flag — it must never leak into the
    // Transaction row (the model has no such column).
    expect(arg.data.confirmDuplicate).toBeUndefined()
  })

  it("does not flag a same date+amount+account row with a different description", async () => {
    mockFindMany.mockResolvedValue([{ description: "enc:Unrelated donation" }])
    await createTransaction(undefined, fd(validTx))
    expect(mockCreate).toHaveBeenCalled()
  })

  it("posts normally when no candidate rows exist", async () => {
    mockFindMany.mockResolvedValue([])
    await createTransaction(undefined, fd(validTx))
    expect(mockCreate).toHaveBeenCalled()
  })

  // a corrupt/unrotated-key candidate row must not make the duplicate
  // check throw for the whole request — it should be skipped (treated as "not
  // a match") like any other non-matching row.
  it("does not throw when a candidate row's description is undecryptable, and posts normally", async () => {
    mockFindMany.mockResolvedValue([{ description: "enc:CORRUPT-ROW" }])
    await createTransaction(undefined, fd(validTx))
    expect(mockCreate).toHaveBeenCalled()
  })
})

// --- updateTransaction ---
describe("updateTransaction", () => {
  it("refuses to edit a row in an invoice reversal pair", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValueOnce({ id: 99 })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toEqual({ error: "This transaction is part of an invoice reversal and cannot be edited or deleted." })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks AUDITOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "AUDITOR" } })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("rejects a CASH-kind payment account", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, pettyCashReceiptId: null, pettyCashExpenseId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockPaymentAccountFindUnique.mockResolvedValue({ kind: "CASH", isActive: true })
    const result = await updateTransaction(1, undefined, fd({ ...validTx, paymentAccountId: "3" }))
    expect(result).toEqual({ error: "Invalid payment account" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("rejects editing a petty-cash transfer mirror", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: 42 })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toHaveProperty("error")
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  describe("XFER account (AUD-3-02)", () => {
    const row = { id: 1, bankRef: null, date: new Date("2026-05-17"), amount: { toString: () => "500" }, type: "INCOME", accountId: 4001, fundId: null, reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, invoiceId: null }
    beforeEach(() => {
      mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
      mockPaymentAccountFindUnique.mockResolvedValue({ kind: "BANK", isActive: true })
      mockUpdateMany.mockResolvedValue({ count: 1 })
    })

    it("rejects moving a row onto the XFER account", async () => {
      mockFindUnique.mockResolvedValue(row)
      mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true, code: "XFER" })
      const result = await updateTransaction(1, undefined, fd({ ...validTx, accountId: "99" }))
      expect(result).toEqual({ error: "Transactions cannot be moved onto the internal transfer account" })
      expect(mockUpdateMany).not.toHaveBeenCalled()
    })

    it("allows editing a row already on the XFER account", async () => {
      mockFindUnique.mockResolvedValue({ ...row, accountId: 99 })
      mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true, code: "XFER" })
      await updateTransaction(1, undefined, fd({ ...validTx, accountId: "99" }))
      expect(mockUpdateMany).toHaveBeenCalled()
    })
  })

  describe("imported deposit adopted by a petty cash transfer", () => {
    const deposit = { id: 1, bankRef: "ANZ_1", date: new Date("2026-05-17"), amount: { toString: () => "500" }, type: "INCOME", accountId: 4001, fundId: null, reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null }
    beforeEach(() => {
      mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
      mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
      mockPaymentAccountFindUnique.mockResolvedValue({ kind: "BANK", isActive: true })
      mockUpdateMany.mockResolvedValue({ count: 1 })
    })

    it("blocks changing the amount", async () => {
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit).mockResolvedValueOnce({ pettyCashTransferId: 7 })
      const result = await updateTransaction(1, undefined, fd({ ...validTx, amount: "600" }))
      expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
      expect(mockUpdateMany).not.toHaveBeenCalled()
    })

    it("allows a fund-only change without reading the leg", async () => {
      mockFindUnique.mockResolvedValueOnce({ ...deposit, fundId: 5 }).mockResolvedValueOnce({ ...deposit, fundId: 5 }) // form clears the fund
      await updateTransaction(1, undefined, fd(validTx))
      expect(mockFindUnique).toHaveBeenCalledTimes(2) // pre-read + in-tx re-read, no leg read
      expect(mockUpdateMany).toHaveBeenCalled()
    })

    it("blocks changing the date", async () => {
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit).mockResolvedValueOnce({ pettyCashTransferId: 7 })
      const result = await updateTransaction(1, undefined, fd({ ...validTx, date: "2026-05-18" }))
      expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
      expect(mockUpdateMany).not.toHaveBeenCalled()
    })

    it("allows description-only edits without reading the leg", async () => {
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit)
      await updateTransaction(1, undefined, fd({ ...validTx, description: "New text" }))
      expect(mockFindUnique).toHaveBeenCalledTimes(2)
    })

    it("blocks an edit when a petty cash link landed on the row after the pre-read", async () => {
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce({ ...deposit, pettyCashTransferId: 9 })
      const result = await updateTransaction(1, undefined, fd(validTx))
      expect(result).toEqual({ error: "Petty cash transactions cannot be edited here — edit via the petty cash session" })
      expect(mockUpdateMany).not.toHaveBeenCalled()
    })

    it("computes the change from the in-tx row, not the stale pre-read", async () => {
      // Pre-read matches the form (no change); a concurrent edit moved the amount before the tx re-read.
      mockFindUnique
        .mockResolvedValueOnce({ ...deposit, amount: { toString: () => "600" } })
        .mockResolvedValueOnce(deposit)
        .mockResolvedValueOnce({ pettyCashTransferId: 7 })
      const result = await updateTransaction(1, undefined, fd({ ...validTx, amount: "600" }))
      expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
    })

    it("releases the transfer link when an imported deposit is moved to another account (AUD-3-12)", async () => {
      const linkClear = prisma.pettyCashTransfer.updateMany as jest.Mock
      linkClear.mockClear()
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit)
      await updateTransaction(1, undefined, fd({ ...validTx, accountId: "4002" }))
      expect(linkClear).toHaveBeenCalledWith({ where: { linkedDepositBankRef: "ANZ_1" }, data: { linkedDepositBankRef: null } })
    })

    it("keeps the transfer link on an edit that leaves the account unchanged", async () => {
      const linkClear = prisma.pettyCashTransfer.updateMany as jest.Mock
      linkClear.mockClear()
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit)
      await updateTransaction(1, undefined, fd({ ...validTx, description: "New text" }))
      expect(linkClear).not.toHaveBeenCalled()
    })

    it("allows key-field edits when the leg is not adopted", async () => {
      mockFindUnique.mockResolvedValueOnce(deposit).mockResolvedValueOnce(deposit).mockResolvedValueOnce({ pettyCashTransferId: null })
      await updateTransaction(1, undefined, fd({ ...validTx, amount: "600" }))
      expect(mockUpdateMany).toHaveBeenCalled()
    })
  })

  it("rejects editing a reconciled transaction", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: true })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toHaveProperty("error")
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("clears familyId to null when empty string provided", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd({ ...validTx, familyId: "" }))
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 1, reconciled: false },
      data: expect.objectContaining({ familyId: null, isGiving: false }),
    })
  })

  it("sets familyId when provided", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 5 })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd({ ...validTx, familyId: "5" }))
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 1, reconciled: false },
      data: expect.objectContaining({ familyId: 5, isGiving: true }),
    })
  })

  it("rejects moving a row onto an archived family (AUD-3-09)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, familyId: null, personId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 5, archivedAt: new Date() })
    const result = await updateTransaction(1, undefined, fd({ ...validTx, familyId: "5" }))
    expect(result).toEqual({ error: "Invalid family" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("keeps the archived family already on the row editable (AUD-3-09)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, familyId: 5, personId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockFamilyFindUnique.mockResolvedValue({ id: 5, archivedAt: new Date() })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd({ ...validTx, familyId: "5" }))
    expect(mockUpdateMany).toHaveBeenCalled()
  })

  it("does not spread the form-only confirmDuplicate flag into the Prisma update", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd({ ...validTx, confirmDuplicate: "true" }))
    const arg = mockUpdateMany.mock.calls[0][0]
    expect(arg.data.confirmDuplicate).toBeUndefined()
  })

  it("never spreads a submitted reconciled=on into the Prisma update", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd({ ...validTx, reconciled: "on" }))
    const arg = mockUpdateMany.mock.calls[0][0]
    expect(arg.data.reconciled).toBeUndefined()
  })

  it("allows editing a historical row on a now-inactive account", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: false, name: "Retired account" })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result?.error).toBeUndefined()
    expect(mockUpdateMany).toHaveBeenCalled()
  })

  it("audit-logs TRANSACTION_UPDATED", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd(validTx))
    expect(mockLogAuditTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), 7, "TRANSACTION_UPDATED", "Transaction", 1, {
      amount: "500",
      type: "INCOME",
      accountId: 4001,
    })
  })

  // --- optimistic concurrency ---

  it("guards the update on the submitted last-seen updatedAt", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    const seen = "2026-07-02T10:00:00.000Z"
    await updateTransaction(1, undefined, fd({ ...validTx, updatedAt: seen }))
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 1, reconciled: false, updatedAt: new Date(seen) },
      data: expect.any(Object),
    })
  })

  it("returns a reload error when the row changed under it (count 0)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 0 })
    const result = await updateTransaction(1, undefined, fd({ ...validTx, updatedAt: "2026-07-02T10:00:00.000Z" }))
    expect(result).toEqual({ error: expect.stringMatching(/changed by someone else/i) })
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("pins the write to the row's read invoiceId so a concurrent payment link conflicts (no token)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, invoiceId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 0 })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, reconciled: false }, data: expect.any(Object) })
    expect(result).toEqual({ error: expect.stringMatching(/changed by someone else/i) })
  })

  it("keeps invoiceId: null alongside the updatedAt token", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, invoiceId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    const seen = "2026-07-02T10:00:00.000Z"
    await updateTransaction(1, undefined, fd({ ...validTx, updatedAt: seen }))
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, reconciled: false, updatedAt: new Date(seen) }, data: expect.any(Object) })
  })

  // AUD-3-08: lock and reconciled are re-checked inside the write transaction.
  it("refuses when the row was reconciled after the pre-check (in-tx read)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValueOnce({ id: 1, reconciled: false }).mockResolvedValueOnce({ id: 1, reconciled: true })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toEqual({ error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before editing." })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("refuses when a lock set after the pre-check covers the row (in-tx lock check)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const stored = new Date("2026-05-01")
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, date: stored })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("This date is in a locked accounting period (on or before 2026-05-31).")
    const result = await updateTransaction(1, undefined, fd(validTx))
    expect(result).toEqual({ error: expect.stringMatching(/locked accounting period/) })
    expect(assertUnlockedTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), stored)
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("falls back to an id-only update when no updatedAt token is submitted", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    await updateTransaction(1, undefined, fd(validTx))
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 1, reconciled: false },
      data: expect.any(Object),
    })
  })
})

// --- deleteTransaction ---
describe("deleteTransaction", () => {
  it("refuses to delete a row in an invoice reversal pair", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValueOnce({ id: 99 })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "This transaction is part of an invoice reversal and cannot be edited or deleted." })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("blocks PASTOR (isAdmin gate)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("blocks AUDITOR (read-only accounting)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "AUDITOR" } })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  const importedDeposit = { id: 1, bankRef: "ANZ_1", type: "INCOME", account: { code: "XFER" } }

  it("blocks deleting an imported deposit whose XFER_OUT leg is adopted by a petty cash transfer", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique
      .mockResolvedValueOnce({ id: 1 }) // pre-read (eligibility is not derived from it)
      .mockResolvedValueOnce(importedDeposit) // in-tx row
      .mockResolvedValueOnce({ pettyCashTransferId: 7 })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
    expect(mockFindUnique).toHaveBeenLastCalledWith({ where: { bankRef: "XFER_OUT_ANZ_1" }, select: { pettyCashTransferId: true } })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("looks up the paired leg for a prefixed deposit bankRef (XFER_OUT_CUSTOM pairs with XFER_OUT_XFER_OUT_CUSTOM)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique
      .mockResolvedValueOnce({ id: 1 })
      .mockResolvedValueOnce({ ...importedDeposit, bankRef: "XFER_OUT_CUSTOM" })
      .mockResolvedValueOnce({ pettyCashTransferId: 7 })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
    expect(mockFindUnique).toHaveBeenLastCalledWith({ where: { bankRef: "XFER_OUT_XFER_OUT_CUSTOM" }, select: { pettyCashTransferId: true } })
  })

  it("reads the paired leg inside the delete transaction only for XFER-account INCOME deposits", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce(importedDeposit).mockResolvedValueOnce({ pettyCashTransferId: null })
    await deleteTransaction(1)
    expect(mockFindUnique).toHaveBeenCalledTimes(3)
    expect(mockDelete).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, reconciled: false } })
    // Skipped (pre-read + in-tx row only): no bankRef, non-XFER account, or EXPENSE type.
    for (const row of [
      { id: 1, bankRef: null, type: "INCOME", account: { code: "XFER" } },
      { id: 1, bankRef: "ANZ_1", type: "INCOME", account: { code: "4001" } },
      { id: 1, bankRef: "ANZ_1", type: "EXPENSE", account: { code: "XFER" } },
    ]) {
      mockFindUnique.mockClear()
      mockFindUnique.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce(row)
      await deleteTransaction(1)
      expect(mockFindUnique).toHaveBeenCalledTimes(2)
    }
  })

  it("clears the session-transfer link of a deleted imported deposit in the delete transaction (AUD-3-12)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce(importedDeposit).mockResolvedValueOnce({ pettyCashTransferId: null })
    mockDelete.mockResolvedValueOnce({ count: 1 })
    const linkClear = prisma.pettyCashTransfer.updateMany as jest.Mock
    linkClear.mockClear()
    await deleteTransaction(1)
    expect(linkClear).toHaveBeenCalledWith({ where: { linkedDepositBankRef: "ANZ_1" }, data: { linkedDepositBankRef: null } })
    // Inside the delete's Serializable transaction (the mocked $transaction runs the callback).
    expect(prisma.$transaction).toHaveBeenCalled()

    // No clear when the delete matched 0 rows, or for a non-deposit row.
    for (const [row, count] of [
      [importedDeposit, 0],
      [{ id: 1, bankRef: "ANZ_1", type: "EXPENSE", account: { code: "XFER" } }, 1],
    ] as const) {
      linkClear.mockClear()
      mockFindUnique.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce(row).mockResolvedValueOnce({ pettyCashTransferId: null })
      mockDelete.mockResolvedValueOnce({ count })
      await deleteTransaction(1)
      expect(linkClear).not.toHaveBeenCalled()
    }
  })

  it("rethrows an unrelated failure from the delete transaction", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, bankRef: null, type: "EXPENSE", amount: 5, accountId: 1, account: { code: "5001" } })
    mockDelete.mockRejectedValueOnce(new Error("db down"))
    await expect(deleteTransaction(1)).rejects.toThrow("db down")
  })

  it("returns AUDIT_FAILED_ERROR and does not report success when the audit write throws", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, bankRef: null, type: "EXPENSE", amount: 5, accountId: 1, account: { code: "5001" } })
    mockLogAuditTx.mockRejectedValueOnce(new Error("audit insert failed"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const result = await deleteTransaction(1)
    spy.mockRestore()
    expect(result).toEqual({ error: AUDIT_FAILED_ERROR })
    // The throw inside the tx rolls the delete back; no post-commit side effects ran.
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("uses delete-specific messages for conflicts and FK violations", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    const txMock = prisma.$transaction as unknown as jest.Mock
    const p2034 = Object.assign(new Error("write conflict"), { code: "P2034" })
    const p2003 = Object.assign(new Error("fk violation"), { code: "P2003" })

    txMock.mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034).mockRejectedValueOnce(p2034)
    const busy = await deleteTransaction(1)
    expect(busy).toEqual({ error: expect.stringMatching(/delete/i) })
    expect(busy).not.toEqual({ error: expect.stringMatching(/save/i) })

    txMock.mockRejectedValueOnce(p2003).mockRejectedValueOnce(p2003)
    const ref = await deleteTransaction(1)
    expect(ref).toEqual({ error: "Can't delete this transaction because other records still reference it." })
    expect(JSON.stringify(ref)).not.toMatch(/just removed/)
  })

  it("deletes and revalidates for ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1 })
    await deleteTransaction(1)
    expect(mockDelete).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, reconciled: false } })
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting")
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting/transactions")
  })

  // AUD-3-08: reconciled and the period lock are re-checked inside the delete transaction.
  it("refuses when the row was reconciled after the pre-check, deleting nothing", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValueOnce({ id: 1, reconciled: false }).mockResolvedValueOnce({ id: 1, reconciled: true })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before deleting." })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("refuses when a lock set after the pre-check covers the row, deleting nothing", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const date = new Date("2018-01-10")
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, date })
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("This date is in a locked accounting period (on or before 2018-12-31).")
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: expect.stringMatching(/locked accounting period/) })
    expect(assertUnlockedTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), date)
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("rejects deleting an invoice payment", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, invoiceId: 11 })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: "This transaction is the payment for an invoice. Unmark the invoice as paid first, then change or delete it." })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("rejects deleting a reconciled transaction", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: true })
    const result = await deleteTransaction(1)
    expect(result).toHaveProperty("error")
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("rejects deleting a petty-cash transfer mirror", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: 42 })
    const result = await deleteTransaction(1)
    expect(result).toHaveProperty("error")
    expect(mockDelete).not.toHaveBeenCalled()
  })

  // --- ATO 7-year retention floor ---

  it("blocks deleting a transaction dated within the 7-year retention window", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const recentDate = new Date()
    recentDate.setFullYear(recentDate.getFullYear() - 1) // 1 year ago
    mockFindUnique.mockResolvedValue({ id: 1, date: recentDate, reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: expect.stringMatching(/retention/i) })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("allows deleting a transaction dated older than 7 years (still subject to other guards)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const oldDate = new Date()
    oldDate.setFullYear(oldDate.getFullYear() - 8) // 8 years ago, past the floor
    mockFindUnique.mockResolvedValue({ id: 1, date: oldDate, reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    await deleteTransaction(1)
    expect(mockDelete).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, reconciled: false } })
  })

  it("returns a conflict (and does not audit) when a payment link landed after the read (0 rows)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, invoiceId: null })
    mockDelete.mockResolvedValue({ count: 0 })
    const result = await deleteTransaction(1)
    expect(result).toEqual({ error: expect.stringMatching(/changed by someone else/i) })
    expect(mockDelete).toHaveBeenCalledWith({ where: { id: 1, invoiceId: null, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, reconciled: false } })
    expect(mockLogAuditTx).not.toHaveBeenCalled()
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("audit-logs TRANSACTION_DELETED with details of the deleted row", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    mockFindUnique.mockResolvedValue({
      id: 1,
      pettyCashReceiptId: null,
      pettyCashExpenseId: null,
      amount: { toString: () => "250" }, // Prisma Decimal mock
      type: "EXPENSE",
      accountId: 5001,
    })
    await deleteTransaction(1)
    expect(mockLogAuditTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), 7, "TRANSACTION_DELETED", "Transaction", 1, {
      amount: 250,
      type: "EXPENSE",
      accountId: 5001,
    })
  })
})

// --- toggleReconciled ---
describe("toggleReconciled", () => {
  beforeEach(() => mockUpdateMany.mockResolvedValue({ count: 1 }))

  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("blocks AUDITOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "AUDITOR" } })
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("returns not found for missing transaction", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue(null)
    const result = await toggleReconciled(99, 1)
    expect(result).toEqual({ error: "Not found" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("rejects a transaction belonging to a different payment account", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 2 })
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: "Not found" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("flips false to true for ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    const result = await toggleReconciled(1, 1)
    expect(result).toBeUndefined()
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 1, reconciled: false }, data: { reconciled: true } })
  })

  it("flips true to false for PASTOR", async () => {
    mockSession.mockResolvedValue({ user: { role: "PASTOR", id: "2" } })
    mockFindUnique.mockResolvedValue({ id: 5, reconciled: true, paymentAccountId: 1 })
    const result = await toggleReconciled(5, 1)
    expect(result).toBeUndefined()
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 5, reconciled: true }, data: { reconciled: false } })
  })

  it("refuses to un-reconcile either half of an invoice-unmark reversal pair", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 5, reconciled: true, paymentAccountId: 1 })
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValueOnce({ id: 99 })
    const result = await toggleReconciled(5, 1)
    expect(result).toEqual({ error: "This transaction is part of an invoice reversal and must stay reconciled." })
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(prisma.auditLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [
        { resourceId: 5, metadata: { path: ["source"], equals: "invoice-unmark" } },
        { resourceId: 5, metadata: { path: ["source"], equals: "manual-reversal" } },
        { metadata: { path: ["reversesTransactionId"], equals: 5 } },
      ] }),
    }))
  })

  it("maps a failed audit write to AUDIT_FAILED_ERROR (the tx callback threw, so Prisma would roll back)", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    mockLogAuditTx.mockRejectedValueOnce(new Error("audit down"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const result = await toggleReconciled(1, 1)
    spy.mockRestore()
    expect(result).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("rethrows an unrelated failure from the toggle transaction", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    mockUpdateMany.mockRejectedValueOnce(new Error("db down"))
    await expect(toggleReconciled(1, 1)).rejects.toThrow("db down")
  })

  it("returns a retry error (not a 500) on a P2034 conflict in the audit write", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    mockLogAuditTx.mockRejectedValueOnce({ code: "P2034" })
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: expect.stringMatching(/try again/i) })
  })

  it("audit-logs the reconciliation state change", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    await toggleReconciled(1, 1)
    expect(mockLogAuditTx).toHaveBeenCalledWith(
      expect.objectContaining({ __isTx: true }),
      1, "TRANSACTION_RECONCILED", "Transaction", 1,
      expect.objectContaining({ reconciled: true, paymentAccountId: 1 })
    )
  })

  it("revalidates both accounting paths", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    await toggleReconciled(1, 1)
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting")
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting/transactions")
  })

  // AUD-3-08: lock re-checked inside the write; the flip is guarded on the flag as read.
  it("refuses when a lock set after the pre-check covers the row, writing nothing", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const date = new Date("2026-05-01")
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1, date })
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("This date is in a locked accounting period (on or before 2026-05-31).")
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: expect.stringMatching(/locked accounting period/) })
    expect(assertUnlockedTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), date)
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("returns a reload error (no audit) when a concurrent toggle already flipped the row", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 1, reconciled: false, paymentAccountId: 1 })
    mockUpdateMany.mockResolvedValueOnce({ count: 0 })
    const result = await toggleReconciled(1, 1)
    expect(result).toEqual({ error: expect.stringMatching(/changed by someone else/i) })
    expect(mockLogAuditTx).not.toHaveBeenCalled()
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("allows petty cash transactions (no petty cash guard)", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 7, reconciled: false, paymentAccountId: 3 })
    const result = await toggleReconciled(7, 3)
    expect(result).toBeUndefined()
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 7, reconciled: false }, data: { reconciled: true } })
  })
})

// --- reconcileMany ---
describe("reconcileMany", () => {
  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await reconcileMany([1, 2], 1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("blocks AUDITOR", async () => {
    mockSession.mockResolvedValue({ user: { role: "AUDITOR", id: "9" } })
    const result = await reconcileMany([1], 1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("rejects an empty selection", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await reconcileMany([], 1)
    expect(result).toEqual({ error: "Invalid selection" })
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it("rejects when a selected id is missing", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    // Asked for 2 ids, only 1 exists → whole batch rejected.
    mockFindMany.mockResolvedValue([{ id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false }])
    const result = await reconcileMany([1, 2], 1)
    expect(result).toEqual({ error: "Not found" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("rejects when a selected row belongs to a different payment account", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
      { id: 2, date: new Date("2026-05-02"), paymentAccountId: 2, reconciled: false },
    ])
    const result = await reconcileMany([1, 2], 1)
    expect(result).toEqual({ error: "Not found" })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("rejects when any selected row is in a locked period", async () => {
    const LOCK_ERR = "This date is in a locked accounting period (on or before 2026-06-30)."
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
    ])
    mockAssertUnlocked.mockResolvedValueOnce(LOCK_ERR)
    const result = await reconcileMany([1], 1)
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("guards the earliest date against the lock", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockUpdateMany.mockResolvedValueOnce({ count: 2 })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-10"), paymentAccountId: 1, reconciled: false },
      { id: 2, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
    ])
    await reconcileMany([1, 2], 1)
    expect(mockAssertUnlocked).toHaveBeenCalledWith(new Date("2026-05-01"))
    // AUD-3-08: and again inside the write transaction.
    expect(assertUnlockedTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), new Date("2026-05-01"))
  })

  it("refuses, writing nothing, when a lock set after the pre-check covers the selection (AUD-3-08)", async () => {
    const LOCK_ERR = "This date is in a locked accounting period (on or before 2026-06-30)."
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([{ id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false }])
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce(LOCK_ERR)
    expect(await reconcileMany([1], 1)).toEqual({ error: LOCK_ERR })
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("maps a failed audit write to AUDIT_FAILED_ERROR with no success message", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([{ id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false }])
    mockUpdateMany.mockResolvedValueOnce({ count: 1 })
    mockLogAuditTx.mockRejectedValueOnce(new Error("audit down"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const result = await reconcileMany([1], 1)
    spy.mockRestore()
    expect(result).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("returns a retry error on a P2034 conflict and rethrows an unrelated failure", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([{ id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false }])
    mockUpdateMany.mockRejectedValueOnce({ code: "P2034" })
    expect(await reconcileMany([1], 1)).toEqual({ error: expect.stringMatching(/try again/i) })
    mockUpdateMany.mockRejectedValueOnce(new Error("db down"))
    await expect(reconcileMany([1], 1)).rejects.toThrow("db down")
  })

  it("writes the audit row on the transaction client", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([{ id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false }])
    mockUpdateMany.mockResolvedValueOnce({ count: 1 })
    await reconcileMany([1], 1)
    expect(mockLogAuditTx).toHaveBeenCalledWith(expect.objectContaining({ __isTx: true }), 1, "TRANSACTION_RECONCILED", "Transaction", undefined, expect.objectContaining({ count: 1 }))
  })

  it("reconciles only the pending rows and reports the count", async () => {
    mockSession.mockResolvedValue({ user: { role: "PASTOR", id: "2" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
      { id: 2, date: new Date("2026-05-02"), paymentAccountId: 1, reconciled: true },
      { id: 3, date: new Date("2026-05-03"), paymentAccountId: 1, reconciled: false },
    ])
    mockUpdateMany.mockResolvedValueOnce({ count: 2 })
    const result = await reconcileMany([1, 2, 3], 1)
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: { in: [1, 3] }, reconciled: false }, data: { reconciled: true } })
    expect(result).toEqual({ success: "2 transactions reconciled." })
  })

  // pl/balance-sheet/budget-vs-actual/funds aggregate ALL transactions
  // since asOfDate regardless of `reconciled` (book balance) — bulk
  // reconciling never changes those figures, so revalidating them here is
  // dead work and inconsistent with toggleReconciled (which never did either).
  it("does not revalidate the report paths", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockUpdateMany.mockResolvedValueOnce({ count: 1 })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
    ])
    await reconcileMany([1], 1)
    expect(mockRevalidate).not.toHaveBeenCalledWith("/accounting/reports/pl")
    expect(mockRevalidate).not.toHaveBeenCalledWith("/accounting/reports/balance-sheet")
    expect(mockRevalidate).not.toHaveBeenCalledWith("/accounting/reports/budget-vs-actual")
    expect(mockRevalidate).not.toHaveBeenCalledWith("/accounting/reports/funds")
  })

  it("writes no audit row when every selected row is already reconciled", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: true },
    ])
    await reconcileMany([1], 1)
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("writes no audit row when a concurrent toggle already flipped every row (count 0)", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
    ])
    mockUpdateMany.mockResolvedValueOnce({ count: 0 })
    await reconcileMany([1], 1)
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("audit-logs the bulk reconcile with a count", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([
      { id: 1, date: new Date("2026-05-01"), paymentAccountId: 1, reconciled: false },
    ])
    mockUpdateMany.mockResolvedValueOnce({ count: 1 })
    await reconcileMany([1], 1)
    expect(mockLogAuditTx).toHaveBeenCalledWith(
      expect.objectContaining({ __isTx: true }),
      1, "TRANSACTION_RECONCILED", "Transaction", undefined,
      expect.objectContaining({ reconciled: true, paymentAccountId: 1, count: 1 })
    )
  })
})

describe("period lock", () => {
  const LOCK_ERR = "This date is in a locked accounting period (on or before 2026-06-30)."

  it("createTransaction rejects a date in the locked period", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockAccountFindUnique.mockResolvedValue({ id: 4001, type: "INCOME", isActive: true })
    mockAssertUnlocked.mockResolvedValueOnce(LOCK_ERR)
    const result = await createTransaction(undefined, fd(validTx))
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("updateTransaction rejects when the stored txn is in the locked period", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 5, date: new Date("2026-05-01"), pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    mockAssertUnlocked.mockResolvedValueOnce(LOCK_ERR)
    const result = await updateTransaction(5, undefined, fd(validTx))
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("updateTransaction rejects moving an unlocked txn INTO the locked period", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 5, date: new Date("2026-08-01"), pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null })
    mockAccountFindUnique.mockResolvedValue({ type: "INCOME", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    // Stored date unlocked (1st assertUnlocked call) → submitted date locked (2nd call)
    mockAssertUnlocked.mockResolvedValueOnce(null).mockResolvedValueOnce(LOCK_ERR)
    const result = await updateTransaction(5, undefined, fd(validTx))
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it("deleteTransaction rejects when the stored txn is in the locked period", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 5, date: new Date("2026-05-01"), pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, amount: 10, type: "INCOME", accountId: 4001 })
    mockAssertUnlocked.mockResolvedValueOnce(LOCK_ERR)
    const result = await deleteTransaction(5)
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("toggleReconciled rejects when the stored txn is in the locked period", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 5, date: new Date("2026-05-01"), reconciled: false, paymentAccountId: 1 })
    mockAssertUnlocked.mockResolvedValueOnce(LOCK_ERR)
    const result = await toggleReconciled(5, 1)
    expect(result).toEqual({ error: LOCK_ERR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// --- reverseTransaction ---
describe("reverseTransaction", () => {
  const plain = {
    id: 7, date: new Date("2026-01-10"), reconciled: false, amount: { toString: () => "120.00" }, type: "EXPENSE", accountId: 5000,
    paymentAccountId: 1, fundId: null, familyId: null, personId: null, isGiving: false,
    pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, invoiceId: null,
  }

  beforeEach(() => {
    mockAccountFindUnique.mockResolvedValue({ type: "EXPENSE", isActive: true })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    mockCreate.mockResolvedValue({ id: 8 })
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
  })

  it("blocks roles without accounting entry access", async () => {
    for (const role of ["VIEWER", "AUDITOR", "OFFICE_ADMIN"]) {
      mockSession.mockResolvedValue({ user: { id: "999", role } })
      expect(await reverseTransaction(7)).toEqual({ error: "Unauthorized" })
    }
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("posts a negative offset of the same type and category, freezes the original, and audits the link", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    mockFindUnique.mockResolvedValue(plain)
    const result = await reverseTransaction(7)
    expect(result).toBeUndefined()
    expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: 7, reconciled: false, invoiceId: null }, data: { reconciled: true } })
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: "-120.00", type: "EXPENSE", accountId: 5000, paymentAccountId: 1, reconciled: true }),
      select: { id: true },
    })
    expect(mockLogAuditTx).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), "TRANSACTION_CREATED", "Transaction", 8,
      expect.objectContaining({ source: "manual-reversal", reversesTransactionId: 7, amount: "-120.00" }),
    )
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting/transactions")
  })

  it.each([
    ["reconciled", { reconciled: true }],
    ["petty cash", { pettyCashExpenseId: 3 }],
    ["invoice-linked", { invoiceId: 4 }],
    ["negative", { amount: { toString: () => "-5.00" } }],
  ])("refuses a %s row", async (_label, patch) => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ ...plain, ...patch })
    const result = await reverseTransaction(7)
    expect(result).toEqual({ error: expect.any(String) })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("refuses a row that is already part of a reversal pair", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue(plain)
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValueOnce({ id: 1 })
    expect(await reverseTransaction(7)).toEqual({ error: "This transaction has already been reversed." })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("refuses when the period is locked", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue(plain)
    mockAssertUnlocked.mockResolvedValueOnce("This date is in a locked accounting period.")
    expect(await reverseTransaction(7)).toEqual({ error: "This date is in a locked accounting period." })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("refuses an imported deposit adopted by a petty cash transfer", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique
      .mockResolvedValueOnce({ ...plain, type: "INCOME" }) // pre-read
      .mockResolvedValueOnce({ ...plain, type: "INCOME", bankRef: "ANZ_1", account: { code: "XFER" } }) // in-tx row
      .mockResolvedValueOnce({ pettyCashTransferId: 7 }) // paired XFER_OUT leg
    const result = await reverseTransaction(7)
    expect(result).toEqual({ error: "This imported deposit is linked to a petty cash transfer. Delete the transfer first." })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("returns Not found for a missing row", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue(null)
    expect(await reverseTransaction(7)).toEqual({ error: "Not found" })
  })
})
