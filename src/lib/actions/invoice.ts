"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { requireRole, requireRoleOnly } from "@/lib/requireRole"
import { logAuditGuardedTx, auditTxErrorResult, AuditWriteError, auditWriteFailedResult } from "@/lib/auditGuard"
import { encryptOrNull, decryptOrNull } from "@/lib/nullableCrypto"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting, canViewAccounting } from "@/lib/roleGuard"
import { InvoiceStatus, UserRole } from "@/lib/generated/prisma/enums"
import { centsToDecimalString, computeInvoiceTotals, INVOICE_PAGE_SIZE, formatInvoiceCursor, invoiceCursorDate, parseInvoiceCursor, parseInvoiceDraft, type InvoiceCursor, type InvoiceDraftInput, type InvoiceLine } from "@/lib/invoice"
import { getInvoiceSettings } from "@/lib/invoiceSettings"
import { Prisma } from "@/lib/generated/prisma/client"
import { isRealCalendarDate, isValidPgId, parseOptimisticUpdatedAt } from "@/lib/validation"
import { serializableWrite as sharedSerializableWrite } from "@/lib/serializableWrite"
import { toCents } from "@/lib/formatting"
import { endOfDayUTC, sydneyTodayYMD } from "@/lib/dates"
import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"

const INVOICES_PATH = "/accounting/invoices"
const CHANGED = { error: "This invoice has changed. Reload and try again." }
const BUSY = { error: "Couldn't save the invoice. Try again." }

export type InvoiceView = {
  id: number; invoiceNo: string | null; status: InvoiceStatus; personId: number | null; customerId: number | null
  recipientName: string; recipientEmail: string | null; recipientAddress: string | null
  /** ABN frozen on the invoice (plaintext, same as Customer.abn); null when none. */
  recipientAbn: string | null
  issueDate: string; dueDate: string; lines: InvoiceLine[]; subtotal: string; gstTotal: string; total: string
  taxInvoice: boolean; accountId: number; accountName: string; fundId: number | null; fundName: string | null
  notes: string | null; sentAt: Date | null; paidAt: Date | null; voidedAt: Date | null; voidReason: string | null
  paymentTransactionId: number | null
  /** Optimistic-concurrency token: the edit form round-trips it so a stale draft save is rejected. */
  updatedAt: Date
}
type InvoiceListRow = {
  id: number; invoiceNo: string | null; status: InvoiceStatus; recipientName: string
  issueDate: string; dueDate: string; total: string; gstTotal: string; paidAt: Date | null
}

/** UTC `YYYY-MM-DD` date part of `d`. */
const ymdOf = (d: Date) => d.toISOString().slice(0, 10)

/**
 * Run an invoice write that validates its account and inserts/updates in one Serializable transaction, so a
 * concurrent account retype/delete can't slip between (see {@link sharedSerializableWrite}). A retried conflict
 * re-validates and returns the normal "Choose an active income account" message, or succeeds.
 * @param fn - the validate-then-write body, run against the transaction client
 * @param label - action name for the server log when the in-transaction audit write fails
 */
async function serializableWrite<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, label: string): Promise<T | { error: string }> {
  try {
    return await sharedSerializableWrite(fn, BUSY)
  } catch (e) {
    // A failed in-transaction audit write rolled the invoice write back; report it instead of a 500.
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, label)
    throw e
  }
}

/**
 * Check the referenced account/fund/recipient exist and are usable. Returns an error message or null.
 * `keepCustomerId` lets a draft keep a customer that was deactivated after it was addressed.
 * `db` is the transaction client when called inside {@link serializableWrite}.
 */
async function validateRefs(d: InvoiceDraftInput, keepCustomerId: number | null, db: Prisma.TransactionClient): Promise<string | null> {
  const account = await db.account.findUnique({ where: { id: d.accountId } })
  if (!account || account.type !== "INCOME" || !account.isActive) return "Choose an active income account"
  if (d.fundId !== null) {
    const fund = await db.fund.findUnique({ where: { id: d.fundId } })
    if (!fund || !fund.isActive) return "Choose an active fund"
  }
  if (d.recipientKind === "person" && d.recipientId !== null) {
    const p = await db.person.findUnique({ where: { id: d.recipientId }, select: { id: true } })
    if (!p) return "Recipient not found"
  }
  if (d.recipientKind === "customer" && d.recipientId !== null) {
    const c = await db.customer.findUnique({ where: { id: d.recipientId } })
    if (!c || (!c.isActive && c.id !== keepCustomerId)) return "Recipient not found"
  }
  return null
}

/**
 * Build the Prisma write payload for a draft: server-computed totals, encrypted contact fields.
 * `recipientAbn` is omitted when the form sent none, so an update leaves the stored ABN unchanged.
 */
function toDraftData(d: InvoiceDraftInput, gstEnabled: boolean) {
  const t = computeInvoiceTotals(d.lines, gstEnabled)
  return {
    personId: d.recipientKind === "person" ? d.recipientId : null,
    customerId: d.recipientKind === "customer" ? d.recipientId : null,
    recipientName: d.recipientName,
    recipientEmail: encryptOrNull(d.recipientEmail),
    recipientAddress: encryptOrNull(d.recipientAddress),
    ...(d.recipientAbn !== undefined ? { recipientAbn: d.recipientAbn || null } : {}),
    issueDate: new Date(d.issueDate),
    dueDate: new Date(d.dueDate),
    lines: d.lines,
    subtotal: centsToDecimalString(t.subtotalCents),
    gstTotal: centsToDecimalString(t.gstCents),
    total: centsToDecimalString(t.totalCents),
    accountId: d.accountId,
    fundId: d.fundId,
    notes: encryptOrNull(d.notes),
  }
}

/** Create a DRAFT invoice (ADMIN | PASTOR). No number is allocated until it is sent. */
export async function createInvoice(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  const parsed = parseInvoiceDraft(formData)
  if ("error" in parsed) return parsed
  const { gstRegistered } = await getInvoiceSettings()
  const data = toDraftData(parsed.data, gstRegistered)
  const uid = gate.actor
  // Validate the account and insert in one Serializable transaction so a concurrent retype/delete of it can't slip between.
  const created = await serializableWrite<{ error: string } | { row: { id: number } }>(async (tx) => {
    const refErr = await validateRefs(parsed.data, null, tx)
    if (refErr) return { error: refErr }
    const row = await tx.invoice.create({ data: { ...data, status: InvoiceStatus.DRAFT, createdById: uid } })
    // Audit inside the transaction so it commits or rolls back with the insert.
    await logAuditGuardedTx(tx, uid, "INVOICE_CREATED", "Invoice", row.id, { total: data.total })
    return { row }
  }, "createInvoice")
  if (!("row" in created)) return created
  const { row } = created
  revalidatePath(INVOICES_PATH)
  redirect(`${INVOICES_PATH}/${row.id}`)
}

/** Update a DRAFT invoice; sent/paid/void invoices are frozen. */
export async function updateInvoice(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invoice not found" }
  const parsed = parseInvoiceDraft(formData)
  if ("error" in parsed) return parsed
  const { gstRegistered } = await getInvoiceSettings()
  const data = toDraftData(parsed.data, gstRegistered)
  // Optimistic concurrency: the edit form submits the draft's last-seen updatedAt and the write matches on it, so
  // two people editing the same draft can't silently overwrite each other (the later save matches 0 rows -> CHANGED).
  // A missing token (older cached form) falls back to the status-only guard. Account validation and the write share
  // one Serializable transaction (see serializableWrite) so a concurrent account retype can't slip between them.
  const seenAt = parseOptimisticUpdatedAt(formData)
  const result = await serializableWrite(async (tx) => {
    const current = await tx.invoice.findUnique({ where: { id }, select: { customerId: true, personId: true, recipientName: true, recipientAbn: true } })
    if (!current) return { error: "Invoice not found" }
    // An omitted ABN keeps the stored one, which is only right while the recipient is unchanged; otherwise
    // the PDF would pair the new recipient with the old recipient's ABN.
    if (parsed.data.recipientAbn === undefined && current.recipientAbn
      && (data.customerId !== current.customerId || data.personId !== current.personId || data.recipientName !== current.recipientName)) {
      return { error: "The recipient changed. Reload the form and choose the ABN explicitly." }
    }
    const refErr = await validateRefs(parsed.data, current.customerId, tx)
    if (refErr) return { error: refErr }
    // Explicit updatedAt: it is the version the send path checks, so never rely on implicit bumps.
    const res = await tx.invoice.updateMany({
      where: { id, status: InvoiceStatus.DRAFT, ...(seenAt ? { updatedAt: seenAt } : {}) },
      data: { ...data, updatedAt: new Date() },
    })
    if (res.count === 0) return CHANGED
    await logAuditGuardedTx(tx, gate.actor, "INVOICE_UPDATED", "Invoice", id, { total: data.total })
    return null
  }, "updateInvoice")
  if (result) return result
  revalidatePath(INVOICES_PATH)
  redirect(`${INVOICES_PATH}/${id}`)
}

/** Delete a DRAFT invoice. Numbered drafts (failed send) cannot be deleted — keeps the sequence gap-free. */
export async function deleteDraftInvoice(id: number): Promise<{ error: string } | { success: string }> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invoice not found" }
  const uid = gate.actor
  let deleted: boolean
  try {
    deleted = await prisma.$transaction(async (tx) => {
      const res = await tx.invoice.deleteMany({ where: { id, status: InvoiceStatus.DRAFT, invoiceNo: null } })
      if (res.count === 0) return false
      await logAuditGuardedTx(tx, uid, "INVOICE_DELETED", "Invoice", id, {})
      return true
    })
  } catch (e) {
    const mapped = auditTxErrorResult(e, "deleteDraftInvoice", BUSY.error)
    if (mapped) return mapped
    throw e
  }
  if (!deleted) return { error: "Only unnumbered draft invoices can be deleted" }
  revalidatePath(INVOICES_PATH)
  return { success: "Draft deleted" }
}

/** Load one invoice for viewers; AUDITOR never receives decrypted contact details or notes. */
export async function getInvoice(id: number): Promise<InvoiceView | null | { error: string }> {
  const gate = await requireRoleOnly(canViewAccounting)
  if ("error" in gate) return gate
  const role = gate.session.user?.role
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return null
  const r = await prisma.invoice.findUnique({
    where: { id },
    omit: { frozenPdf: true },
    include: { account: { select: { name: true } }, fund: { select: { name: true } }, payment: { select: { id: true } } },
  })
  if (!r) return null
  const masked = role === UserRole.AUDITOR
  return {
    id: r.id, invoiceNo: r.invoiceNo, status: r.status, personId: r.personId, customerId: r.customerId,
    recipientName: r.recipientName,
    recipientEmail: masked ? null : decryptOrNull(r.recipientEmail),
    recipientAddress: masked ? null : decryptOrNull(r.recipientAddress),
    recipientAbn: r.recipientAbn,
    issueDate: ymdOf(r.issueDate), dueDate: ymdOf(r.dueDate), lines: r.lines as InvoiceLine[],
    subtotal: r.subtotal.toString(), gstTotal: r.gstTotal.toString(), total: r.total.toString(),
    taxInvoice: r.taxInvoice, accountId: r.accountId, accountName: r.account.name,
    fundId: r.fundId, fundName: r.fund?.name ?? null,
    notes: masked ? null : decryptOrNull(r.notes),
    sentAt: r.sentAt, paidAt: r.paidAt, voidedAt: r.voidedAt, voidReason: r.voidReason,
    paymentTransactionId: r.payment?.id ?? null,
    updatedAt: r.updatedAt,
  }
}

/** `overdue` = sent, unpaid and past the due date (Sydney today); it overrides `status`. */
export type InvoiceListFilter = { status?: InvoiceStatus; overdue?: boolean; from?: string; to?: string; after?: string; before?: string }
export type InvoicePage = { rows: InvoiceListRow[]; nextCursor: string | null; prevCursor: string | null }

/** Keyset predicate for rows strictly past `c` in `(issueDate, id)` order: `lt` walks older, `gt` newer. */
function keysetWhere(c: InvoiceCursor, op: "lt" | "gt") {
  const day = new Date(c.issueDate)
  return { AND: [{ OR: [{ issueDate: { [op]: day } }, { issueDate: day, id: { [op]: c.id } }] }] }
}

/**
 * One page of invoices (no PII beyond recipient name), newest first (`issueDate desc, id desc`),
 * filtered by status and issue-date range. `after` / `before` are keyset cursors from a previous
 * page's `nextCursor` / `prevCursor`; a malformed cursor is ignored (first page), and so is a
 * `from` / `to` that isn't a real YYYY-MM-DD date (an Invalid Date would make Prisma throw).
 */
export async function listInvoices(filter: InvoiceListFilter = {}): Promise<InvoicePage | { error: string }> {
  const gate = await requireRoleOnly(canViewAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  const issueDate: { gte?: Date; lte?: Date } = {}
  if (filter.from && isRealCalendarDate(filter.from)) issueDate.gte = new Date(filter.from)
  if (filter.to && isRealCalendarDate(filter.to)) issueDate.lte = new Date(filter.to)
  const after = parseInvoiceCursor(filter.after)
  // `after` wins by presence: a malformed one means first page, never a fallback `before` walk.
  const before = filter.after ? null : parseInvoiceCursor(filter.before)
  const keyset = after ? keysetWhere(after, "lt") : before ? keysetWhere(before, "gt") : {}
  const found = await prisma.invoice.findMany({
    where: {
      ...(filter.overdue
        ? { status: InvoiceStatus.SENT, dueDate: { lt: new Date(sydneyTodayYMD()) } }
        : filter.status ? { status: filter.status } : {}),
      ...(issueDate.gte || issueDate.lte ? { issueDate } : {}), ...keyset,
    },
    orderBy: before ? [{ issueDate: "asc" }, { id: "asc" }] : [{ issueDate: "desc" }, { id: "desc" }],
    take: INVOICE_PAGE_SIZE + 1, // one extra row tells us whether another page exists
    select: { id: true, invoiceNo: true, status: true, recipientName: true, issueDate: true, dueDate: true, total: true, gstTotal: true, paidAt: true, lines: true },
  })
  const hasMore = found.length > INVOICE_PAGE_SIZE
  const page = found.slice(0, INVOICE_PAGE_SIZE)
  if (before) page.reverse() // fetched ascending to walk backwards; show newest first
  const edge = (r?: { issueDate: Date; id: number }) => (r ? formatInvoiceCursor({ issueDate: invoiceCursorDate(r.issueDate), id: r.id }) : null)
  // Arriving via `after` means rows newer than the cursor exist behind us; via `before`, older ones do.
  const nextCursor = (before || hasMore) && page.length ? edge(page.at(-1)) : null
  const prevCursor = ((after && page.length) || (before && hasMore)) ? edge(page[0]) : null
  const { gstRegistered } = await getInvoiceSettings()
  const rows = page.map(({ lines, ...r }) => {
    // Drafts show totals for the current GST setting (same as the detail page and draft PDF).
    const t = r.status === InvoiceStatus.DRAFT ? computeInvoiceTotals(lines as InvoiceLine[], gstRegistered) : null
    return {
      ...r, issueDate: ymdOf(r.issueDate), dueDate: ymdOf(r.dueDate),
      total: t ? centsToDecimalString(t.totalCents) : r.total.toString(),
      gstTotal: t ? centsToDecimalString(t.gstCents) : r.gstTotal.toString(),
    }
  })
  return { rows, nextCursor, prevCursor }
}

export type InvoiceSummary = { outstandingCents: number; outstandingCount: number; paidCents: number; paidCount: number; gstCollectedCents: number }

/** Outstanding (all SENT) plus paid and GST collected for invoices paid within [from, to] (cash basis), in cents. */
export async function getInvoiceSummary(period: { from: string; to: string }): Promise<InvoiceSummary | { error: string }> {
  const gate = await requireRoleOnly(canViewAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isRealCalendarDate(period?.from) || !isRealCalendarDate(period?.to) || period.from > period.to) return { error: "Invalid period" }
  const [outstanding, paid] = await Promise.all([
    prisma.invoice.aggregate({ where: { status: InvoiceStatus.SENT }, _sum: { total: true }, _count: { _all: true } }),
    prisma.invoice.aggregate({
      where: { status: InvoiceStatus.PAID, paidAt: { gte: new Date(period.from), lte: endOfDayUTC(new Date(period.to)) } },
      _sum: { total: true, gstTotal: true }, _count: { _all: true },
    }),
  ])
  return {
    outstandingCents: toCents(outstanding._sum.total), outstandingCount: outstanding._count._all,
    paidCents: toCents(paid._sum.total), paidCount: paid._count._all, gstCollectedCents: toCents(paid._sum.gstTotal),
  }
}

/** Prefill contact for the picker: a member's email + their family address, or a customer's saved details. `abn` is the customer's saved ABN ("" for members). */
export async function getRecipientContact(kind: "person" | "customer", id: number): Promise<{ email: string; address: string; abn: string } | { error: string }> {
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Not found" }
  if (kind === "person") {
    const p = await prisma.person.findUnique({
      where: { id },
      select: { email: true, family: { select: { address: true, suburb: true, state: true, postcode: true } } },
    })
    if (!p) return { error: "Not found" }
    const f = p.family
    const line2 = [decryptOrNull(f?.suburb ?? null), decryptOrNull(f?.state ?? null), decryptOrNull(f?.postcode ?? null)].filter(Boolean).join(" ")
    const address = [decryptOrNull(f?.address ?? null), line2].filter(Boolean).join("\n")
    return { email: decryptOrNull(p.email) ?? "", address, abn: "" }
  }
  const c = await prisma.customer.findUnique({ where: { id } })
  if (!c) return { error: "Not found" }
  return { email: decryptOrNull(c.email) ?? "", address: decryptOrNull(c.address) ?? "", abn: c.abn ?? "" }
}
