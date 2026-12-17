jest.mock("@/lib/featureFlags")
import { createInvoice, updateInvoice, deleteDraftInvoice, getInvoice, getRecipientContact, listInvoices, getInvoiceSummary } from "@/lib/actions/invoice"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
import { redirect } from "next/navigation"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/invoiceSettings", () => ({ getInvoiceSettings: jest.fn(async () => ({ gstRegistered: true, paymentDetails: "" })) }))
jest.mock("@/lib/prisma", () => {
  // Interactive transactions run their callback against a distinct tx client, so a write that bypasses `tx` fails.
  const tx = {
    invoice: { create: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn(), findUnique: jest.fn() },
    account: { findUnique: jest.fn() },
    fund: { findUnique: jest.fn() },
    person: { findUnique: jest.fn() },
    customer: { findUnique: jest.fn() },
  }
  const prisma: Record<string, unknown> = {
    invoice: { findUnique: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    person: { findUnique: jest.fn() },
    customer: { findUnique: jest.fn() },
    __tx: tx,
  }
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(tx))
  return { prisma, Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } }
})

type TxMocks = Record<"invoice" | "account" | "fund" | "person" | "customer", Record<string, jest.Mock>>
const tx = (prisma as unknown as { __tx: TxMocks }).__tx
const mockAuth = auth as jest.Mock
const as = (role: string) => mockAuth.mockResolvedValue({ user: { id: "1", role } })
function fd(o: Record<string, string> = {}) {
  const f = new FormData()
  const base: Record<string, string> = {
    recipientKind: "customer", recipientId: "3", recipientName: "Example Scouts", recipientEmail: "scouts@example.com",
    recipientAddress: "1 Example St", issueDate: "2026-10-11", dueDate: "2026-10-25", accountId: "4", fundId: "", notes: "",
    lines: JSON.stringify([{ description: "Hall hire", qty: "2", unitPrice: "150.00", gst: true }]), ...o,
  }
  for (const [k, v] of Object.entries(base)) f.set(k, v)
  return f
}
beforeEach(() => {
  jest.clearAllMocks(); as("ADMIN")
  ;(tx.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "INCOME", isActive: true })
  ;(tx.customer.findUnique as jest.Mock).mockResolvedValue({ id: 3, isActive: true })
  ;(tx.invoice.create as jest.Mock).mockResolvedValue({ id: 11 })
  ;(tx.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
})

describe("createInvoice", () => {
  it.each(["OFFICE_ADMIN", "AUDITOR", "VIEWER", "EVENT_ORGANISER"])("rejects %s", async (r) => {
    as(r); expect(await createInvoice(undefined, fd())).toEqual({ error: "Unauthorized" })
  })
  it("computes totals server-side, encrypts contact, audits, redirects", async () => {
    await createInvoice(undefined, fd())
    expect(tx.invoice.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      status: "DRAFT", customerId: 3, personId: null, recipientName: "Example Scouts",
      recipientEmail: "enc:scouts@example.com", recipientAddress: "enc:1 Example St",
      subtotal: "300.00", gstTotal: "30.00", total: "330.00", accountId: 4, fundId: null, createdById: 1,
      lines: [{ description: "Hall hire", qty: 2, unitPriceCents: 15000, gst: true }],
    }) })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "INVOICE_CREATED", "Invoice", 11, { total: "330.00" })
    expect(redirect).toHaveBeenCalledWith("/accounting/invoices/11")
  })
  it("stores the typed recipient ABN (spaces stripped) on the invoice, null when blank", async () => {
    await createInvoice(undefined, fd({ recipientAbn: "51 824 753 556" }))
    expect(tx.invoice.create).toHaveBeenCalledWith({ data: expect.objectContaining({ recipientAbn: "51824753556" }) })
    ;(tx.invoice.create as jest.Mock).mockClear()
    await createInvoice(undefined, fd({ recipientAbn: "" }))
    expect(tx.invoice.create).toHaveBeenCalledWith({ data: expect.objectContaining({ recipientAbn: null }) })
  })
  it("rejects a malformed recipient ABN", async () => {
    expect(await createInvoice(undefined, fd({ recipientAbn: "123" }))).toEqual({ error: "ABN must be 11 digits" })
  })
  it("ignores GST when not registered", async () => {
    const { getInvoiceSettings } = jest.requireMock("@/lib/invoiceSettings")
    getInvoiceSettings.mockResolvedValueOnce({ gstRegistered: false, paymentDetails: "" })
    await createInvoice(undefined, fd())
    expect(tx.invoice.create).toHaveBeenCalledWith({ data: expect.objectContaining({ gstTotal: "0.00", total: "300.00" }) })
  })
  it("rejects a non-income or inactive account", async () => {
    ;(tx.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "EXPENSE", isActive: true })
    expect(await createInvoice(undefined, fd())).toEqual({ error: "Choose an active income account" })
  })
  it("rejects an unknown customer", async () => {
    ;(tx.customer.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await createInvoice(undefined, fd())).toEqual({ error: "Recipient not found" })
  })
  it("rejects a missing person", async () => {
    ;(tx.person.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await createInvoice(undefined, fd({ recipientKind: "person", recipientId: "5" }))).toEqual({ error: "Recipient not found" })
  })
  it("rejects an inactive fund", async () => {
    ;(tx.fund.findUnique as jest.Mock).mockResolvedValue({ id: 2, isActive: false })
    expect(await createInvoice(undefined, fd({ fundId: "2" }))).toEqual({ error: "Choose an active fund" })
  })
  it("validates the account and inserts in one Serializable transaction (closes the retype/delete race)", async () => {
    await createInvoice(undefined, fd())
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
  })
  it("retries after a Serializable conflict and re-validates against the committed state", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    await createInvoice(undefined, fd())
    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
    expect(redirect).toHaveBeenCalledWith("/accounting/invoices/11")
    // The account was retyped by the winner: the retry now returns the ordinary validation message.
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    ;(tx.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "EXPENSE", isActive: true })
    ;(tx.invoice.create as jest.Mock).mockClear()
    expect(await createInvoice(undefined, fd())).toEqual({ error: "Choose an active income account" })
    expect(tx.invoice.create).not.toHaveBeenCalled()
  })
  it("retries when the account was deleted first (FK violation), ending in the validation message", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2003" })
    ;(tx.account.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await createInvoice(undefined, fd())).toEqual({ error: "Choose an active income account" })
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ cause: { kind: "ForeignKeyConstraintViolation" } })
    ;(tx.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "INCOME", isActive: true })
    await createInvoice(undefined, fd())
    expect(redirect).toHaveBeenCalledWith("/accounting/invoices/11")
  })
  it("stops retrying after repeated conflicts and asks the user to try again", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValue({ code: "P2034" })
    expect(await createInvoice(undefined, fd())).toEqual({ error: "Couldn't save the invoice. Try again." })
    expect(prisma.$transaction).toHaveBeenCalledTimes(3)
    expect(redirect).not.toHaveBeenCalled()
    ;(prisma.$transaction as jest.Mock).mockImplementation((fn: (t: unknown) => unknown) => fn(tx))
  })
  it("rethrows unexpected database errors", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("boom"))
    await expect(createInvoice(undefined, fd())).rejects.toThrow("boom")
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce(null)
    await expect(createInvoice(undefined, fd())).rejects.toBeNull()
  })
})

describe("updateInvoice", () => {
  beforeEach(() => (tx.invoice.findUnique as jest.Mock).mockResolvedValue({ customerId: 3 }))
  it("rejects an invalid id", async () => {
    expect(await updateInvoice(2 ** 31, undefined, fd())).toEqual({ error: "Invoice not found" })
    expect(tx.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("saves a set recipient ABN (spaces stripped)", async () => {
    await updateInvoice(11, undefined, fd({ recipientAbn: "51 824 753 556" }))
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ recipientAbn: "51824753556" }) }))
  })
  it("clears the ABN when the field is submitted blank", async () => {
    await updateInvoice(11, undefined, fd({ recipientAbn: "" }))
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ recipientAbn: null }) }))
  })
  it("leaves the stored ABN unchanged when the form has no recipientAbn key", async () => {
    await updateInvoice(11, undefined, fd())
    const { data } = (tx.invoice.updateMany as jest.Mock).mock.calls[0][0]
    expect(data).not.toHaveProperty("recipientAbn")
  })
  it("rejects a recipient change that omits the ABN while one is stored", async () => {
    ;(tx.invoice.findUnique as jest.Mock).mockResolvedValue({ customerId: 8, personId: null, recipientName: "Other Group", recipientAbn: "51824753556" })
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: "The recipient changed. Reload the form and choose the ABN explicitly." })
    expect(tx.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("lets a draft keep a customer deactivated after it was addressed", async () => {
    ;(tx.customer.findUnique as jest.Mock).mockResolvedValue({ id: 3, isActive: false })
    await updateInvoice(11, undefined, fd())
    expect(tx.invoice.updateMany).toHaveBeenCalled()
  })
  it("still rejects switching to a different inactive customer", async () => {
    ;(tx.invoice.findUnique as jest.Mock).mockResolvedValue({ customerId: 8 })
    ;(tx.customer.findUnique as jest.Mock).mockResolvedValue({ id: 3, isActive: false })
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: "Recipient not found" })
  })
  it("only updates drafts", async () => {
    ;(tx.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 11, status: "DRAFT" } }))
  })
  it("matches on the submitted last-seen updatedAt and runs Serializable", async () => {
    const seen = "2026-10-11T01:02:03.456Z"
    await updateInvoice(11, undefined, fd({ updatedAt: seen }))
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 11, status: "DRAFT", updatedAt: new Date(seen) } }))
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
  })
  it("returns CHANGED when another save bumped updatedAt first (0 rows)", async () => {
    ;(tx.invoice.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await updateInvoice(11, undefined, fd({ updatedAt: "2026-10-11T01:02:03.456Z" })))
      .toEqual({ error: "This invoice has changed. Reload and try again." })
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(redirect).not.toHaveBeenCalled()
  })
  it("ignores a malformed updatedAt token (status-only guard)", async () => {
    await updateInvoice(11, undefined, fd({ updatedAt: "not-a-date" }))
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 11, status: "DRAFT" } }))
  })
  it("reports a vanished invoice from inside the transaction", async () => {
    ;(tx.invoice.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: "Invoice not found" })
    expect(tx.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("rejects a draft saved onto an account retyped to EXPENSE (validated inside the transaction)", async () => {
    ;(tx.account.findUnique as jest.Mock).mockResolvedValue({ id: 4, type: "EXPENSE", isActive: true })
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: "Choose an active income account" })
    expect(tx.invoice.updateMany).not.toHaveBeenCalled()
  })
  it("bumps updatedAt explicitly (the send path's version check)", async () => {
    await updateInvoice(11, undefined, fd())
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ updatedAt: expect.any(Date) }) }))
  })
  it("audits on success", async () => {
    await updateInvoice(11, undefined, fd())
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "INVOICE_UPDATED", "Invoice", 11, { total: "330.00" })
  })
  it("maps an in-transaction audit write failure to AUDIT_FAILED_ERROR (write rolled back)", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    expect(await updateInvoice(11, undefined, fd())).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe("deleteDraftInvoice", () => {
  it("audits in the transaction and rolls back on audit failure", async () => {
    ;(tx.invoice.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await deleteDraftInvoice(11)).toEqual({ success: "Draft deleted" })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "INVOICE_DELETED", "Invoice", 11, {})
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    expect(await deleteDraftInvoice(11)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("skips the audit when nothing was deleted", async () => {
    ;(tx.invoice.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
    await deleteDraftInvoice(11)
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("deletes only drafts", async () => {
    ;(tx.invoice.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await deleteDraftInvoice(11)).toEqual({ error: "Only unnumbered draft invoices can be deleted" })
    expect(tx.invoice.deleteMany).toHaveBeenCalledWith({ where: { id: 11, status: "DRAFT", invoiceNo: null } })
  })
})

describe("getInvoice", () => {
  const row = {
    id: 11, invoiceNo: null, status: "DRAFT", personId: null, customerId: 3, recipientName: "Example Scouts",
    recipientEmail: "enc:scouts@example.com", recipientAddress: "enc:1 Example St",
    issueDate: new Date("2026-10-11"), dueDate: new Date("2026-10-25"),
    lines: [{ description: "Hall hire", qty: 2, unitPriceCents: 15000, gst: true }],
    subtotal: { toString: () => "300.00" }, gstTotal: { toString: () => "30.00" }, total: { toString: () => "330.00" },
    taxInvoice: false, accountId: 4, account: { name: "Hall hire" }, fundId: null, fund: null, notes: "enc:n",
    sentAt: null, paidAt: null, voidedAt: null, voidReason: null, payment: null,
  }
  beforeEach(() => (prisma.invoice.findUnique as jest.Mock).mockResolvedValue(row))
  it("never loads the frozen PDF blob", async () => {
    as("OFFICE_ADMIN")
    await getInvoice(11)
    expect(prisma.invoice.findUnique).toHaveBeenCalledWith(expect.objectContaining({ omit: { frozenPdf: true } }))
  })
  it("decrypts for OFFICE_ADMIN", async () => {
    as("OFFICE_ADMIN")
    expect(await getInvoice(11)).toEqual(expect.objectContaining({ recipientEmail: "scouts@example.com", notes: "n", issueDate: "2026-10-11", total: "330.00" }))
  })
  it("masks for AUDITOR", async () => {
    as("AUDITOR")
    expect(await getInvoice(11)).toEqual(expect.objectContaining({ recipientName: "Example Scouts", recipientEmail: null, recipientAddress: null, notes: null }))
  })
  it("rejects VIEWER", async () => { as("VIEWER"); expect(await getInvoice(11)).toEqual({ error: "Unauthorized" }) })
})

describe("getRecipientContact", () => {
  it("builds a person's address from their family", async () => {
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({
      email: "enc:p@example.com", family: { address: "enc:2 Example Rd", suburb: "enc:Exampleton", state: "enc:NSW", postcode: "enc:2000" },
    })
    expect(await getRecipientContact("person", 5)).toEqual({ email: "p@example.com", address: "2 Example Rd\nExampleton NSW 2000", abn: "" })
  })
  it("returns a customer's saved ABN for the editor to prefill", async () => {
    ;(prisma.customer.findUnique as jest.Mock).mockResolvedValue({ email: "enc:c@example.com", address: null, abn: "51824753556" })
    expect(await getRecipientContact("customer", 3)).toEqual({ email: "c@example.com", address: "", abn: "51824753556" })
  })
  it("rejects AUDITOR", async () => { as("AUDITOR"); expect(await getRecipientContact("person", 5)).toEqual({ error: "Unauthorized" }) })
})

describe("listInvoices", () => {
  const base = { id: 11, invoiceNo: null, recipientName: "Example Scouts", issueDate: new Date("2026-10-11"), dueDate: new Date("2026-10-25"), paidAt: null,
    lines: [{ description: "Hall hire", qty: 2, unitPriceCents: 15000, gst: true }] }
  it("denies a signed-out caller and an AUDITOR-below role without querying", async () => {
    mockAuth.mockResolvedValue(null)
    expect(await listInvoices()).toEqual({ error: "Unauthorized" })
    as("VIEWER")
    expect(await listInvoices()).toEqual({ error: "Unauthorized" })
    expect(prisma.invoice.findMany).not.toHaveBeenCalled()
  })
  it("still lists for an AUDITOR whose session id is malformed (read-only gate resolves no actor id)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "not-a-number", role: "AUDITOR" } })
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([])
    expect(await listInvoices()).toEqual(expect.objectContaining({ rows: [] }))
  })
  it("recomputes draft totals with the current GST setting but keeps sent totals", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([
      { ...base, status: "DRAFT", total: { toString: () => "300.00" }, gstTotal: { toString: () => "0.00" } },
      { ...base, id: 12, invoiceNo: "INV-0001", status: "SENT", total: { toString: () => "300.00" }, gstTotal: { toString: () => "0.00" } },
    ])
    const { rows } = (await listInvoices()) as { rows: unknown[] }
    expect(rows).toEqual([
      expect.objectContaining({ id: 11, total: "330.00", gstTotal: "30.00", issueDate: "2026-10-11" }),
      expect.objectContaining({ id: 12, total: "300.00", gstTotal: "0.00" }),
    ])
    expect(rows).not.toEqual(expect.arrayContaining([expect.objectContaining({ lines: expect.anything() })]))
  })
  it("applies status and date filters", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([])
    await listInvoices({ status: "SENT" as never, from: "2026-10-01", to: "2026-10-31" })
    expect(prisma.invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "SENT", issueDate: { gte: new Date("2026-10-01"), lte: new Date("2026-10-31") } },
    }))
  })
  it("overdue filter lists SENT invoices due before today (Sydney), overriding status", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([])
    // 15:00 UTC on 30 Jun is already 1 Jul in Sydney (AEST), so the cutoff must be 1 Jul, not the UTC day.
    jest.useFakeTimers().setSystemTime(new Date("2026-06-30T15:00:00Z"))
    try {
      await listInvoices({ overdue: true, status: "PAID" as never })
    } finally {
      jest.useRealTimers()
    }
    const where = (prisma.invoice.findMany as jest.Mock).mock.calls.at(-1)[0].where
    expect(where.status).toBe("SENT")
    expect(where.dueDate).toEqual({ lt: new Date("2026-07-01") })
  })
  it("ignores a malformed or impossible date filter instead of passing Invalid Date to Prisma", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([])
    await listInvoices({ from: "garbage", to: "2026-02-30" })
    expect((prisma.invoice.findMany as jest.Mock).mock.calls.at(-1)[0].where).toEqual({})
  })
  const mk = (n: number, day = "2026-10-11") => Array.from({ length: n }, (_, i) => ({ ...base, id: 100 - i, issueDate: new Date(day), status: "SENT", total: { toString: () => "1.00" }, gstTotal: { toString: () => "0.00" } }))
  const lastWhere = () => (prisma.invoice.findMany as jest.Mock).mock.calls.at(-1)[0]
  it("first page: fetches page size + 1, no where cursor, next but no prev when more exist", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(mk(51))
    const r = (await listInvoices()) as { rows: unknown[]; nextCursor: string | null; prevCursor: string | null }
    expect(lastWhere().take).toBe(51)
    expect(lastWhere().where).toEqual({})
    expect(lastWhere().orderBy).toEqual([{ issueDate: "desc" }, { id: "desc" }])
    expect(r.rows).toHaveLength(50)
    expect(r.nextCursor).toBe("2026-10-11_51")
    expect(r.prevCursor).toBeNull()
  })
  it("exactly a page of rows has no next", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(mk(50))
    expect(await listInvoices()).toEqual(expect.objectContaining({ nextCursor: null, prevCursor: null }))
  })
  it("after: keyset where AND-ed with filters, prev cursor points at first row", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(mk(3))
    const r = await listInvoices({ status: "SENT" as never, from: "2026-10-01", after: "2026-10-11_90" })
    const day = new Date("2026-10-11")
    expect(lastWhere().where).toEqual({
      status: "SENT", issueDate: { gte: new Date("2026-10-01") },
      AND: [{ OR: [{ issueDate: { lt: day } }, { issueDate: day, id: { lt: 90 } }] }],
    })
    expect(r).toEqual(expect.objectContaining({ prevCursor: "2026-10-11_100", nextCursor: null }))
  })
  it("emits a date-only cursor and keysets on the DATE so same-day rows past a page boundary aren't skipped", async () => {
    const rows = mk(51).map((r) => ({ ...r, issueDate: new Date("2026-10-11") }))
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(rows)
    const r = (await listInvoices()) as { nextCursor: string | null }
    expect(r.nextCursor).toBe("2026-10-11_51")
    await listInvoices({ after: r.nextCursor! })
    const day = new Date("2026-10-11")
    expect(lastWhere().where).toEqual({ AND: [{ OR: [{ issueDate: { lt: day } }, { issueDate: day, id: { lt: 51 } }] }] })
  })
  it("before: walks ascending, returns rows newest first, next always present", async () => {
    const asc = mk(3).reverse() // ids 98, 99, 100 as fetched ascending
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(asc)
    const r = (await listInvoices({ before: "2026-10-11_97" })) as { rows: { id: number }[]; nextCursor: string | null; prevCursor: string | null }
    const day = new Date("2026-10-11")
    expect(lastWhere().orderBy).toEqual([{ issueDate: "asc" }, { id: "asc" }])
    expect(lastWhere().where).toEqual({ AND: [{ OR: [{ issueDate: { gt: day } }, { issueDate: day, id: { gt: 97 } }] }] })
    expect(r.rows.map((x) => x.id)).toEqual([100, 99, 98])
    expect(r.nextCursor).toBe("2026-10-11_98")
    expect(r.prevCursor).toBeNull()
  })
  it("before with more rows behind sets prev from the newest visible row", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue(mk(51).reverse())
    const r = (await listInvoices({ before: "2026-10-11_1" })) as { rows: unknown[]; prevCursor: string | null }
    expect(r.rows).toHaveLength(50)
    expect(r.prevCursor).toBe("2026-10-11_99")
  })
  it("ignores a malformed cursor (first page) and prefers after over before", async () => {
    ;(prisma.invoice.findMany as jest.Mock).mockResolvedValue([])
    await listInvoices({ after: "garbage", before: "2026-10-11_0" })
    expect(lastWhere().where).toEqual({})
    // A present-but-malformed `after` still wins: first page, not a `before` walk.
    await listInvoices({ after: "garbage", before: "2026-10-11_9" })
    expect(lastWhere().where).toEqual({})
    expect(lastWhere().orderBy).toEqual([{ issueDate: "desc" }, { id: "desc" }])
    await listInvoices({ after: "2026-10-11_5", before: "2026-10-11_9" })
    expect(lastWhere().orderBy).toEqual([{ issueDate: "desc" }, { id: "desc" }])
  })
  it("rejects VIEWER", async () => { as("VIEWER"); expect(await listInvoices()).toEqual({ error: "Unauthorized" }) })
})

describe("getInvoiceSummary", () => {
  const period = { from: "2026-10-01", to: "2026-10-31" }
  it("rejects VIEWER", async () => {
    as("VIEWER")
    expect(await getInvoiceSummary(period)).toEqual({ error: "Unauthorized" })
    expect(prisma.invoice.aggregate).not.toHaveBeenCalled()
  })
  it("sums outstanding SENT and PAID-in-period totals in cents (AUDITOR may read)", async () => {
    as("AUDITOR")
    ;(prisma.invoice.aggregate as jest.Mock)
      .mockResolvedValueOnce({ _sum: { total: { toString: () => "160.00" } }, _count: { _all: 2 } })
      .mockResolvedValueOnce({ _sum: { total: { toString: () => "330.00" }, gstTotal: { toString: () => "30.00" } }, _count: { _all: 1 } })
    expect(await getInvoiceSummary(period)).toEqual({ outstandingCents: 16000, outstandingCount: 2, paidCents: 33000, paidCount: 1, gstCollectedCents: 3000 })
    expect(prisma.invoice.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "SENT" } }))
    expect(prisma.invoice.aggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "PAID", paidAt: { gte: new Date("2026-10-01"), lte: new Date("2026-10-31T23:59:59.999Z") } },
    }))
  })
  it.each([[{ from: "not-a-date", to: "2026-10-31" }], [{ from: "2026-10-01", to: "2026-02-30" }], [{ from: "2026-10-31", to: "2026-10-01" }]])("rejects an invalid period %j", async (bad) => {
    expect(await getInvoiceSummary(bad)).toEqual({ error: "Invalid period" })
    expect(prisma.invoice.aggregate).not.toHaveBeenCalled()
  })
  it("treats empty sums as zero", async () => {
    ;(prisma.invoice.aggregate as jest.Mock).mockResolvedValue({ _sum: { total: null, gstTotal: null }, _count: { _all: 0 } })
    expect(await getInvoiceSummary(period)).toEqual({ outstandingCents: 0, outstandingCount: 0, paidCents: 0, paidCount: 0, gstCollectedCents: 0 })
  })
})
