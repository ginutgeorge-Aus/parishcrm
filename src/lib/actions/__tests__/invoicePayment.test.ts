jest.mock("@/lib/featureFlags")
import { markInvoicePaid, unmarkInvoicePaid, listPaymentCandidates } from "@/lib/actions/invoicePayment"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
import { assertUnlocked, assertUnlockedTx, getAccountingLockDate } from "@/lib/accountingLock"
import { sendEmail } from "@/lib/email"
import { logger } from "@/lib/logger"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null), holdAccountingLock: jest.fn(async () => undefined), assertUnlocked: jest.fn(async () => null), getAccountingLockDate: jest.fn(async () => null) }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(async () => undefined) }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettingsFresh: jest.fn(async () => ({ name: "Live Church" })) }))
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`), safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: jest.fn(), updateMany: jest.fn() },
    transaction: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), create: jest.fn(), findMany: jest.fn() },
    auditLog: { findFirst: jest.fn(), findMany: jest.fn() },
    paymentAccount: { findUnique: jest.fn() },
    account: { findUnique: jest.fn() },
    fund: { findUnique: jest.fn() },
    $transaction: jest.fn(), $queryRaw: jest.fn(),
  },
}))

const mockAuth = auth as jest.Mock
const as = (role: string) => mockAuth.mockResolvedValue({ user: { id: "1", role } })
const dec = (s: string) => ({ toString: () => s })
const inv = { id: 11, status: "SENT", invoiceNo: "INV-0007", recipientName: "Example Scouts", recipientEmail: "enc:scouts@example.com",
  personId: null, total: dec("330.00"), issueDate: new Date("2026-10-11"), accountId: 4, fundId: null, issuer: { name: "Example Church" } }
const income = { id: 50, type: "INCOME", invoiceId: null, isGiving: false, accountId: 4, fundId: null, amount: dec("330.00"), date: new Date("2026-10-20"),
  reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, updatedAt: new Date("2026-10-20T01:00:00Z") }
const LINKABLE = { invoiceId: null, isGiving: false, reconciled: false, pettyCashReceiptId: null, pettyCashExpenseId: null, pettyCashTransferId: null, account: { code: { not: "XFER" } } }
beforeEach(() => {
  jest.clearAllMocks(); as("ADMIN")
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma))
  ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue(inv)
  ;(prisma.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue(income)
  ;(prisma.transaction.create as jest.Mock).mockResolvedValue({ id: 51 })
  ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 51, reconciled: false, amount: { toString: () => "120.00" }, accountId: 4, paymentAccountId: 2, fundId: 3, personId: null, date: new Date("2026-10-20") })
  ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "create", transactionId: 51 } })
  ;(prisma.auditLog.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.paymentAccount.findUnique as jest.Mock).mockResolvedValue({ id: 2, kind: "BANK", isActive: true })
  ;(prisma.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "INCOME", isActive: true })
  ;(prisma.fund.findUnique as jest.Mock).mockResolvedValue({ id: 3, isActive: true })
})

describe("markInvoicePaid — link", () => {
  it.each([[undefined], [null], [{}], [{ mode: "LINK" }]])("rejects unknown input %j before any invoice read (AUD-5-57)", async (input) => {
    expect(await markInvoicePaid(11, input as never)).toEqual({ error: "Invalid payment mode" })
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled()
  })
  const link = { mode: "link" as const, transactionId: 50, sendReceipt: false }
  it.each(["OFFICE_ADMIN", "AUDITOR", "VIEWER"])("rejects %s", async (r) => {
    as(r)
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Unauthorized" })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("never loads the frozen PDF blob", async () => {
    await markInvoicePaid(11, link)
    expect(prisma.invoice.findUnique).toHaveBeenCalledWith({ where: { id: 11 }, omit: { frozenPdf: true } })
  })
  it("links and flips to PAID", async () => {
    expect(await markInvoicePaid(11, link)).toEqual({ success: "INV-0007 marked paid" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, ...LINKABLE, updatedAt: income.updatedAt }, data: { invoiceId: 11, accountId: 4, fundId: null } })
    expect(prisma.invoice.updateMany).toHaveBeenCalledWith({ where: { id: 11, status: "SENT" }, data: { status: "PAID", paidAt: new Date("2026-10-20") } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "INVOICE_PAID", "Invoice", 11, { invoiceNo: "INV-0007", transactionId: 50, mode: "link" })
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it("recategorises a transaction posted elsewhere to the invoice's account and fund, and audits the move", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, fundId: 3 })
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, accountId: 9, fundId: null })
    expect(await markInvoicePaid(11, link)).toEqual({ success: "INV-0007 marked paid" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { invoiceId: 11, accountId: 4, fundId: 3 } }))
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "INVOICE_PAID", "Invoice", 11, { invoiceNo: "INV-0007", transactionId: 50, mode: "link", recategorisedFrom: { accountId: 9, fundId: null } })
  })
  it("refuses to link when the invoice's account is inactive", async () => {
    ;(prisma.account.findUnique as jest.Mock).mockResolvedValueOnce({ id: 4, type: "INCOME", isActive: false })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "The invoice's income account is inactive — reactivate it first" })
  })
  it("refuses to link a transaction on the XFER account", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, account: { code: "XFER" } })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Pick an income transaction that is not linked to another invoice" })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("rejects an invalid id", async () => {
    expect(await markInvoicePaid(11, { ...link, transactionId: -1 })).toEqual({ error: "Invalid transaction" })
    expect(await markInvoicePaid(0, link)).toEqual({ error: "Invoice not found" })
  })
  it("rejects amount mismatch", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, amount: dec("300.00") })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "The transaction amount must equal the invoice total ($330.00)" })
  })
  it("rejects an expense or already-linked transaction", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, type: "EXPENSE" })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Pick an income transaction that is not linked to another invoice" })
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, invoiceId: 9 })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Pick an income transaction that is not linked to another invoice" })
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, isGiving: true })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Pick an income transaction that is not linked to another invoice" })
  })
  it.each([["pettyCashReceiptId"], ["pettyCashExpenseId"], ["pettyCashTransferId"]])("rejects a petty-cash mirror (%s)", async (k) => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, [k]: 7 })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Petty cash transactions can't be linked to an invoice" })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("rejects a reconciled transaction", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, reconciled: true })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "This transaction is reconciled. Un-reconcile it on the Reconciliation page before linking." })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("rejects a payment dated before the invoice was issued", async () => {
    ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...income, date: new Date("2026-10-01") })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "The payment can't be dated before the invoice was issued" })
  })
  it("rejects a locked period", async () => {
    ;(assertUnlocked as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Period locked" })
  })
  it("re-checks the lock inside the transaction, before the flip (AUD-3-08)", async () => {
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Period locked" })
    expect(assertUnlockedTx).toHaveBeenCalledWith(prisma, income.date)
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  })
  it("rejects when not SENT", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, status: "DRAFT" })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Only sent invoices can be marked paid" })
  })
  it("fails cleanly if the invoice changed mid-flight", async () => {
    ;(prisma.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("rolls back if the transaction was linked elsewhere mid-flight", async () => {
    ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await markInvoicePaid(11, link)).toEqual({ error: "This invoice has changed. Reload and try again." })
  })
  it("rolls back and returns AUDIT_FAILED_ERROR when the audit write fails (link and create)", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    expect(await markInvoicePaid(11, link)).toEqual({ error: AUDIT_FAILED_ERROR })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    expect(await markInvoicePaid(11, { mode: "create", date: "2026-10-20", paymentAccountId: 2, sendReceipt: false })).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it("logs and reports a database failure instead of calling it a conflict", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("connection lost"))
    expect(await markInvoicePaid(11, link)).toEqual({ error: "Couldn't save the payment. Try again." })
    expect(logger.error).toHaveBeenCalledWith("[invoicePayment] write failed", { message: "connection lost" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("markInvoicePaid — create", () => {
  const create = { mode: "create" as const, date: "2026-10-20", paymentAccountId: 2, sendReceipt: true }
  it("re-checks the lock inside the transaction and writes nothing when it is now locked (AUD-3-08)", async () => {
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await markInvoicePaid(11, create)).toEqual({ error: "Period locked" })
    expect(assertUnlockedTx).toHaveBeenCalledWith(prisma, new Date("2026-10-20"))
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it("creates an income transaction, links it, emails a payment-received note", async () => {
    expect(await markInvoicePaid(11, create)).toEqual({ success: "INV-0007 marked paid" })
    expect(prisma.transaction.create).toHaveBeenCalledWith({ data: {
      date: new Date("2026-10-20"), type: "INCOME", amount: "330.00", accountId: 4, paymentAccountId: 2, fundId: null,
      personId: null, reference: "enc:INV-0007", invoiceId: 11, description: "enc:Invoice INV-0007 — Example Scouts",
    } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "INVOICE_PAID", "Invoice", 11, { invoiceNo: "INV-0007", transactionId: 51, mode: "create" })
    expect(sendEmail).toHaveBeenCalledWith("scouts@example.com", "Payment received — invoice INV-0007",
      expect.stringContaining("Example Church"), expect.stringContaining("We received your payment of $330.00 on 20 October 2026"))
  })
  it("falls back to the live church name when the issuer snapshot has none", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, issuer: null })
    await markInvoicePaid(11, create)
    expect(sendEmail).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(String), expect.stringContaining("Live Church"))
  })
  it.each([
    [{ id: 2, kind: "CASH", isActive: true }],
    [{ id: 2, kind: "BANK", isActive: false }],
    [null],
  ])("rejects payment account %o", async (pa) => {
    ;(prisma.paymentAccount.findUnique as jest.Mock).mockResolvedValue(pa)
    expect(await markInvoicePaid(11, create)).toEqual({ error: "Choose an active bank account" })
  })
  it("rejects an invalid payment account id", async () => {
    expect(await markInvoicePaid(11, { ...create, paymentAccountId: 1.5 })).toEqual({ error: "Choose an active bank account" })
  })
  it("rejects an invalid date", async () => {
    expect(await markInvoicePaid(11, { ...create, date: "2026-02-30" })).toEqual({ error: "Invalid payment date" })
  })
  it("rejects a date before issue", async () => {
    expect(await markInvoicePaid(11, { ...create, date: "2026-10-10" })).toEqual({ error: "The payment can't be dated before the invoice was issued" })
  })
  it("rejects an inactive income account or fund", async () => {
    ;(prisma.account.findUnique as jest.Mock).mockResolvedValueOnce({ id: 4, type: "INCOME", isActive: false })
    expect(await markInvoicePaid(11, create)).toEqual({ error: "The invoice's income account is inactive — reactivate it first" })
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, fundId: 3 })
    ;(prisma.fund.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, isActive: false })
    expect(await markInvoicePaid(11, create)).toEqual({ error: "The invoice's fund is inactive — reactivate it first" })
  })
  it("returns CHANGED without creating when the invoice is no longer SENT", async () => {
    ;(prisma.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await markInvoicePaid(11, create)).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("warns but keeps PAID when the email fails, without logging the address", async () => {
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error("550 scouts@example.com rejected"))
    expect(await markInvoicePaid(11, create)).toEqual({ success: "INV-0007 marked paid", warning: "Receipt not sent: the email could not be delivered" })
    expect(logger.error).toHaveBeenCalledWith("[invoicePayment] receipt email failed", { invoiceId: 11 })
  })
  it("warns when a receipt is requested but there is no email", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, recipientEmail: null })
    expect(await markInvoicePaid(11, create)).toEqual({ success: "INV-0007 marked paid", warning: "Receipt not sent: no recipient email" })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe("unmarkInvoicePaid", () => {
  beforeEach(() => (prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, status: "PAID", paidAt: new Date("2026-10-20") }))
  it("rejects AUDITOR", async () => {
    as("AUDITOR")
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "Unauthorized" })
  })
  it("keeps the created income row, unlinks it and adds an offsetting negative row, so re-marking paid cannot double it", async () => {
    ;(prisma.transaction.create as jest.Mock).mockResolvedValueOnce({ id: 52 })
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment kept and cancelled by a negative entry dated today — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 51, invoiceId: 11, paymentAccountId: 2, reconciled: false }, data: { invoiceId: null, reconciled: true } })
    expect(prisma.transaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "INCOME", amount: "-120.00", accountId: 4, reconciled: true }),
    }))
    expect(prisma.invoice.updateMany).toHaveBeenCalledWith({ where: { id: 11, status: "PAID" }, data: { status: "SENT", paidAt: null } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "INVOICE_UNPAID", "Invoice", 11, { invoiceNo: "INV-0007", transactionId: 51, reversalTransactionId: 52 })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "TRANSACTION_CREATED", "Transaction", 52, { amount: "-120.00", type: "INCOME", accountId: 4, source: "invoice-unmark", invoiceId: 11, reversesTransactionId: 51 })
  })
  it("conflicts and unlinks nothing when a link audit row is for a different transaction", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 49, recategorisedFrom: { accountId: 9, fundId: 3 } } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("refuses to unmark a created payment that is reconciled", async () => {
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 51, reconciled: true })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "The payment is reconciled. Un-reconcile it on the Reconciliation page before unmarking." })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("conflicts when the guarded unlink matches nothing", async () => {
    ;(prisma.transaction.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("conflicts and deletes nothing when the linked row is not the one the audit row created", async () => {
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 77, reconciled: false })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "This invoice has changed. Reload and try again." })
  })
  it("unlinks without restoring when the recorded account was deleted", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 50, recategorisedFrom: { accountId: 9, fundId: 3 } } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false })
    ;(prisma.account.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment unlinked — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, invoiceId: 11 }, data: { invoiceId: null } })
  })
  it("unlinks without restoring when the recorded fund was deleted", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 50, recategorisedFrom: { accountId: 9, fundId: 3 } } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false })
    ;(prisma.fund.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment unlinked — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, invoiceId: 11 }, data: { invoiceId: null } })
  })
  it("unlinks a linked row and restores its previous account and fund", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 50, recategorisedFrom: { accountId: 9, fundId: 3 } } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false })
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment unlinked — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, invoiceId: 11, reconciled: false }, data: { invoiceId: null, accountId: 9, fundId: 3 } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "INVOICE_UNPAID", "Invoice", 11, { invoiceNo: "INV-0007", transactionId: 50, restoredTo: { accountId: 9, fundId: 3 } })
  })
  it("unlinks a linked row without recategorisation when none was recorded", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 50 } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: true })
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment unlinked — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, invoiceId: 11 }, data: { invoiceId: null } })
  })
  it("returns AUDIT_FAILED_ERROR when the audit write fails", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ status: "PAID", invoiceNo: "INV-0007", paidAt: null })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    expect(await unmarkInvoicePaid(11)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("locks the invoice row before reading the audit row", async () => {
    await unmarkInvoicePaid(11)
    expect((prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((prisma.auditLog.findFirst as jest.Mock).mock.invocationCallOrder[0])
  })
  it("unlinks without recategorising a no-audit row that has no payment account (cannot be an invoice-created payment)", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: true, amount: dec("330.00"), accountId: 4, paymentAccountId: null, fundId: null, personId: null, date: new Date("2026-10-20") })
    expect(await unmarkInvoicePaid(11)).toEqual({ success: "Payment unlinked — INV-0007 is unpaid again" })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({ where: { id: 50, invoiceId: 11 }, data: { invoiceId: null } })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("still checks the paid date's lock for a no-audit unlink-only row", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false, amount: dec("330.00"), accountId: 4, paymentAccountId: null, fundId: null, personId: null, date: new Date("2026-10-20") })
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "Period locked" })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("refuses, writing nothing, when no INVOICE_PAID audit row exists", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await unmarkInvoicePaid(11)).toEqual({ error: expect.stringContaining("no audit record") })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  })
  it("refuses when today's reversal date is in a locked period", async () => {
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "Period locked" })
    expect(assertUnlockedTx).toHaveBeenCalledTimes(1)
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("refuses to unmark a created payment whose paid date is in a locked period, writing nothing", async () => {
    ;(assertUnlockedTx as jest.Mock).mockImplementation(async (_tx: unknown, d: Date) => (d.getTime() === new Date("2026-10-20").getTime() ? "Period locked" : null))
    const res = await unmarkInvoicePaid(11)
    ;(assertUnlockedTx as jest.Mock).mockImplementation(async () => null)
    expect(res).toEqual({ error: expect.stringContaining("locked accounting period") })
    expect(assertUnlockedTx).toHaveBeenCalledWith(prisma, new Date("2026-10-20"))
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("refuses when the created payment row's own date is locked even if the invoice paidAt is open", async () => {
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 51, reconciled: false, amount: dec("120.00"), accountId: 4, paymentAccountId: 2, fundId: 3, personId: null, date: new Date("2026-09-01") })
    ;(assertUnlockedTx as jest.Mock).mockImplementation(async (_tx: unknown, d: Date) => (d.getTime() === new Date("2026-09-01").getTime() ? "Period locked" : null))
    const res = await unmarkInvoicePaid(11)
    ;(assertUnlockedTx as jest.Mock).mockImplementation(async () => null)
    expect(res).toEqual({ error: expect.stringContaining("locked accounting period") })
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("refuses a created payment when its account or fund is inactive, writing nothing", async () => {
    ;(prisma.account.findUnique as jest.Mock).mockResolvedValueOnce({ id: 4, type: "INCOME", isActive: false })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "The invoice's income account is inactive — reactivate it first" })
    ;(prisma.fund.findUnique as jest.Mock).mockResolvedValueOnce({ id: 3, isActive: false })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "The invoice's fund is inactive — reactivate it first" })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.transaction.create).not.toHaveBeenCalled()
  })
  it("reverses a create-mode payment whose audit row has no transaction id (link row + payment account)", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "create" } })
    expect(await unmarkInvoicePaid(11)).toEqual({ success: expect.stringContaining("negative entry") })
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 51, invoiceId: 11, paymentAccountId: 2 }) }))
  })
  it("refuses a create-mode audit row without an id when the linked row has no payment account", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "create" } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 51, reconciled: false, amount: dec("120.00"), accountId: 4, paymentAccountId: null, fundId: 3, personId: null, date: new Date("2026-10-20") })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: expect.stringContaining("no audit record") })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("checks the paid date's lock when unlinking a linked row", async () => {
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ metadata: { mode: "link", transactionId: 50 } })
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 50, reconciled: false })
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce("Period locked")
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "Period locked" })
    expect(assertUnlockedTx).toHaveBeenCalledWith(prisma, new Date("2026-10-20"))
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("rejects when not PAID", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue(inv)
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "Only paid invoices can be unmarked" })
  })
  it("returns CHANGED on a race", async () => {
    ;(prisma.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await unmarkInvoicePaid(11)).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(prisma.transaction.updateMany).not.toHaveBeenCalled()
  })
})

describe("reversed originals", () => {
  it("rejects linking a transaction an unmark already reversed", async () => {
    ;(prisma.auditLog.findMany as jest.Mock).mockResolvedValue([{ metadata: { reversesTransactionId: 50 } }])
    expect(await markInvoicePaid(11, { mode: "link", transactionId: 50, sendReceipt: false })).toEqual({ error: expect.stringContaining("reversed") })
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled()
    expect(prisma.$queryRaw).toHaveBeenCalled()
    expect((prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((prisma.auditLog.findMany as jest.Mock).mock.invocationCallOrder[0])
  })
  it("omits reversed originals from the candidate list", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ status: "SENT", total: dec("330.00"), issueDate: new Date("2026-10-11") })
    const row = (id: number) => ({ id, date: new Date("2026-10-20"), amount: dec("330.00"), reference: null, paymentAccountRel: null, account: { name: "A" } })
    ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([row(50), row(52)])
    ;(prisma.auditLog.findMany as jest.Mock).mockResolvedValue([{ metadata: { reversesTransactionId: 50 } }])
    const res = await listPaymentCandidates(11)
    expect((res as { id: number }[]).map((r) => r.id)).toEqual([52])
  })
})

describe("listPaymentCandidates", () => {
  it("rejects OFFICE_ADMIN", async () => {
    as("OFFICE_ADMIN")
    expect(await listPaymentCandidates(11)).toEqual({ error: "Unauthorized" })
  })
  it("filters unlinked, non-giving income with equal amount on/after issue date", async () => {
    ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([{ id: 50, date: new Date("2026-10-20"), amount: dec("330.00"), reference: "INV-0007", paymentAccountRel: { name: "Main" }, account: { name: "Donations" } }])
    expect(await listPaymentCandidates(11)).toEqual([{ id: 50, date: "2026-10-20", amount: "330.00", reference: "INV-0007", paymentAccountName: "Main", accountName: "Donations" }])
    expect(prisma.transaction.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { type: "INCOME", ...LINKABLE, amount: "330.00", date: { gte: inv.issueDate } }, take: 20,
    }))
  })
  it("starts after the lock date when it is later than the issue date", async () => {
    ;(getAccountingLockDate as jest.Mock).mockResolvedValueOnce(new Date("2026-10-15"))
    ;(prisma.transaction.findMany as jest.Mock).mockResolvedValue([])
    await listPaymentCandidates(11)
    expect(prisma.transaction.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ date: { gte: new Date("2026-10-16") } }) }))
  })
  it("returns nothing for an invoice that is no longer SENT", async () => {
    ;(prisma.invoice.findUnique as jest.Mock).mockResolvedValue({ ...inv, status: "PAID" })
    expect(await listPaymentCandidates(11)).toEqual([])
    expect(prisma.transaction.findMany).not.toHaveBeenCalled()
  })
})
