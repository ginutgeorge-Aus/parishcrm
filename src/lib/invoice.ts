// Pure invoice maths, numbering and form parsing — NO prisma/server-only
// imports, so InvoiceForm (client) can reuse computeInvoiceTotals for its live
// preview while the server stays the source of truth for stored totals.
import { z } from "zod"
import { MONEY_DECIMAL_RE, isRealCalendarDate, isValidEmail, isValidPgId } from "@/lib/validation"
import { toCents } from "@/lib/formatting"

export const INVOICE_MAX_LINES = 50
/** Invoices per page on the invoice list (cursor-paginated). */
export const INVOICE_PAGE_SIZE = 50
const GST_RATE_DIVISOR = 10 // 10% GST
/** Largest total a Decimal(10,2) column holds: 99,999,999.99. */
const MAX_INVOICE_TOTAL_CENTS = 9_999_999_999

export type InvoiceLine = { description: string; qty: number; unitPriceCents: number; gst: boolean }
export type InvoiceTotals = { subtotalCents: number; gstCents: number; totalCents: number }

/** GST for one line in integer cents: 10% of qty × unit price, rounded half up; 0 when not applicable. */
export function lineGstCents(line: InvoiceLine, gstEnabled: boolean): number {
  if (!gstEnabled || !line.gst) return 0
  return Math.round((line.qty * line.unitPriceCents) / GST_RATE_DIVISOR)
}

/** Subtotal (GST-exclusive), GST and total for a set of lines, all in integer cents. */
export function computeInvoiceTotals(lines: InvoiceLine[], gstEnabled: boolean): InvoiceTotals {
  let subtotalCents = 0
  let gstCents = 0
  for (const l of lines) {
    subtotalCents += l.qty * l.unitPriceCents
    gstCents += lineGstCents(l, gstEnabled)
  }
  return { subtotalCents, gstCents, totalCents: subtotalCents + gstCents }
}

/** Integer cents → "1234.56" for a Prisma Decimal write. Throws on negative/non-integer input. */
export function centsToDecimalString(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("centsToDecimalString: invalid cents")
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`
}

/** Display number for an invoice sequence: INV-0001. */
export function formatInvoiceNo(seq: number): string {
  return `INV-${String(seq).padStart(4, "0")}`
}

const ymd = (label: string) =>
  z.string().refine(isRealCalendarDate, `Invalid ${label}`)

const InvoiceLineInputSchema = z.object({
  description: z.string().trim().min(1, "Each line needs a description").max(500, "Must be 500 characters or fewer"),
  qty: z.coerce.string().regex(/^(?!0+$)\d{1,4}$/, "Quantity must be a whole number from 1 to 9999"),
  unitPrice: z.string().max(12, "Must be 12 characters or fewer").regex(MONEY_DECIMAL_RE, "Unit price must be a dollar amount with up to 2 decimals"),
  gst: z.boolean(),
})

const InvoiceDraftSchema = z
  .object({
    recipientKind: z.enum(["person", "customer", "none"]),
    recipientId: z.string(),
    recipientName: z.string().trim().min(1, "Recipient name is required").max(200, "Must be 200 characters or fewer"),
    recipientEmail: z.string().trim().max(254, "Must be 254 characters or fewer")
      .refine((e) => e === "" || isValidEmail(e), "Enter a valid email"),
    recipientAddress: z.string().trim().max(500, "Must be 500 characters or fewer"),
    recipientAbn: z.string().trim().transform((v) => v.replace(/\s/g, ""))
      .refine((v) => v === "" || /^\d{11}$/.test(v), "ABN must be 11 digits").optional(),
    issueDate: ymd("issue date"),
    dueDate: ymd("due date"),
    accountId: z.string().regex(/^\d+$/, "Choose an income account"),
    fundId: z.string().regex(/^\d*$/, "Invalid fund"),
    notes: z.string().trim().max(2000, "Must be 2,000 characters or fewer"),
    lines: z.array(InvoiceLineInputSchema).min(1, "Add at least one line").max(INVOICE_MAX_LINES, "Too many lines"),
  })
  .refine((d) => d.dueDate >= d.issueDate, { message: "Due date must be on or after the issue date" })
  .refine((d) => d.recipientKind === "none" || /^\d+$/.test(d.recipientId), { message: "Choose a recipient" })

export type InvoiceDraftInput = {
  recipientKind: "person" | "customer" | "none"
  recipientId: number | null
  recipientName: string
  recipientEmail: string
  recipientAddress: string
  /** 11 digits, "" to clear, or undefined when the form sent no `recipientAbn` key (leave the stored value alone). */
  recipientAbn: string | undefined
  issueDate: string
  dueDate: string
  accountId: number
  fundId: number | null
  notes: string
  lines: InvoiceLine[]
}

/**
 * Parse + validate the invoice draft form (lines arrive as a JSON hidden field).
 * A form without a `recipientAbn` key yields `recipientAbn: undefined` (not ""), so a stale tab or another
 * caller can't wipe a backfilled ABN.
 */
export function parseInvoiceDraft(formData: FormData): { data: InvoiceDraftInput } | { error: string } {
  let rawLines: unknown
  try {
    rawLines = JSON.parse(String(formData.get("lines") ?? "[]"))
  } catch {
    return { error: "Invalid line items" }
  }
  const str = (k: string) => String(formData.get(k) ?? "")
  const parsed = InvoiceDraftSchema.safeParse({
    recipientKind: str("recipientKind"), recipientId: str("recipientId"), recipientName: str("recipientName"),
    recipientEmail: str("recipientEmail"), recipientAddress: str("recipientAddress"), recipientAbn: formData.has("recipientAbn") ? str("recipientAbn") : undefined,
    issueDate: str("issueDate"), dueDate: str("dueDate"), accountId: str("accountId"),
    fundId: str("fundId"), notes: str("notes"), lines: rawLines,
  })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid invoice" }
  const d = parsed.data
  const ids = [d.accountId, d.fundId, d.recipientKind === "none" ? "" : d.recipientId]
    .filter((v) => v !== "")
    .map((v) => Number.parseInt(v, 10))
  if (!ids.every(isValidPgId)) return { error: "Invalid reference" }
  const lines = d.lines.map((l) => ({
    description: l.description,
    qty: Number.parseInt(l.qty, 10),
    unitPriceCents: toCents(l.unitPrice),
    gst: l.gst,
  }))
  // Worst case (GST on) must still fit the Decimal(10,2) total column.
  if (computeInvoiceTotals(lines, true).totalCents > MAX_INVOICE_TOTAL_CENTS) {
    return { error: "Invoice total is too large" }
  }
  return {
    data: {
      recipientKind: d.recipientKind,
      recipientId: d.recipientKind === "none" ? null : Number.parseInt(d.recipientId, 10),
      recipientName: d.recipientName,
      recipientEmail: d.recipientEmail,
      recipientAddress: d.recipientAddress,
      recipientAbn: d.recipientAbn,
      issueDate: d.issueDate,
      dueDate: d.dueDate,
      accountId: Number.parseInt(d.accountId, 10),
      fundId: d.fundId === "" ? null : Number.parseInt(d.fundId, 10),
      notes: d.notes,
      lines,
    },
  }
}

/** Keyset position in the invoice list (`issueDate desc, id desc`). */
/** `issueDate` is `YYYY-MM-DD`; a legacy full ISO timestamp from an in-flight URL is still accepted on parse. */
export type InvoiceCursor = { issueDate: string; id: number }

/**
 * The cursor form of a stored `issueDate`: `YYYY-MM-DD`. The column is a DATE, so it never carries a time.
 */
export function invoiceCursorDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Encode a list position as `<date>_id` for the `after`/`before` URL params. */
export function formatInvoiceCursor(c: InvoiceCursor): string {
  return `${c.issueDate}_${c.id}`
}

/**
 * Strictly parse a `YYYY-MM-DD_id` cursor, or a legacy `<ISO timestamp>_id` one from an in-flight
 * URL; anything malformed or out of range yields null (caller falls back to page 1).
 */
export function parseInvoiceCursor(raw: unknown): InvoiceCursor | null {
  if (typeof raw !== "string") return null
  const m = /^(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}\.\d{3}Z)?)_(\d{1,10})$/.exec(raw)
  if (!m || !isRealCalendarDate(m[1].slice(0, 10))) return null
  // A timestamp must round-trip exactly (rejects 25:00, 23:59:60 etc.).
  if (m[1].length > 10) {
    const t = new Date(m[1])
    if (Number.isNaN(t.getTime()) || t.toISOString() !== m[1]) return null
  }
  const id = Number(m[2])
  return isValidPgId(id) ? { issueDate: m[1], id } : null
}
