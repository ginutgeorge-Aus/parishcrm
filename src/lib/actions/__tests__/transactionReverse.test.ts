/** @jest-environment node */

jest.mock("@/lib/featureFlags")
import { reverseTransaction } from "../transaction"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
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
    auditLog: { findFirst: jest.fn() },
    transaction: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  }
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma))
  return { prisma }
})

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { assertUnlocked, assertUnlockedTx } from "@/lib/accountingLock"
import { logAuditTx } from "@/lib/audit"
import { revalidatePath } from "next/cache"
const mockAuth = auth as jest.Mock
const mockAssertUnlocked = assertUnlocked as jest.Mock
const mockAssertUnlockedTx = assertUnlockedTx as jest.Mock
const mockLogAuditTx = logAuditTx as jest.Mock
const mockRevalidate = revalidatePath as jest.Mock

const baseRow = {
  id: 5,
  date: new Date("2026-07-01T00:00:00.000Z"),
  amount: { toString: () => "100.00" },
  type: "INCOME",
  accountId: 2,
  paymentAccountId: 1,
  fundId: null,
  familyId: null,
  personId: null,
  isGiving: false,
  reconciled: false,
  pettyCashReceiptId: null,
  pettyCashExpenseId: null,
  pettyCashTransferId: null,
  invoiceId: null,
  bankRef: null,
  account: { code: "OFFERING" },
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(prisma.$transaction as jest.Mock).mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma))
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockAssertUnlocked.mockResolvedValue(null)
  mockAssertUnlockedTx.mockResolvedValue(null)
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue(baseRow)
  ;(prisma.account.findUnique as jest.Mock).mockResolvedValue({ type: "INCOME", isActive: true, name: "Offering" })
  ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.transaction.create as jest.Mock).mockResolvedValue({ id: 9 })
})

describe("reverseTransaction", () => {
  it("reverses, audits CREATED plus RECONCILED for both rows, and revalidates reconciliation", async () => {
    await expect(reverseTransaction(5)).resolves.toBeUndefined()
    expect(mockLogAuditTx.mock.calls.map((c) => [c[2], c[3], c[4]])).toEqual([
      ["TRANSACTION_CREATED", "Transaction", 9],
      ["TRANSACTION_RECONCILED", "Transaction", 5],
      ["TRANSACTION_RECONCILED", "Transaction", 9],
    ])
    expect(mockLogAuditTx.mock.calls[1][5]).toMatchObject({ reconciled: true, paymentAccountId: 1 })
    expect(mockRevalidate).toHaveBeenCalledWith("/accounting/reconciliation")
  })

  it("refuses to reverse a row on the XFER clearing account", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...baseRow, account: { code: "XFER" } })
    const r = await reverseTransaction(5)
    expect(r).toEqual({ error: "Transactions on the internal transfer account cannot be reversed here." })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
    expect(mockLogAuditTx).not.toHaveBeenCalled()
  })

  it("re-checks the accounting lock inside the transaction", async () => {
    mockAssertUnlockedTx.mockResolvedValue("Period is locked")
    const r = await reverseTransaction(5)
    expect(r).toEqual({ error: "Period is locked" })
    expect(mockAssertUnlockedTx).toHaveBeenCalled()
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })

  it("returns the REVERSE_BUSY error when the original was reconciled concurrently", async () => {
    ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const r = await reverseTransaction(5)
    expect(r).toEqual({ error: "Couldn't reverse the transaction because it was being changed at the same time. Try again." })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
    expect(mockRevalidate).not.toHaveBeenCalled()
  })

  it("maps an audit write failure to the audit-failed error without revalidating", async () => {
    mockLogAuditTx.mockRejectedValueOnce(new Error("audit down"))
    const r = await reverseTransaction(5)
    expect(r).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(mockRevalidate).not.toHaveBeenCalled()
  })
})
