"use server"

import { z } from "zod"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { requireRole, requireRoleOnly } from "@/lib/requireRole"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { encryptOrNull, decryptOrNull } from "@/lib/nullableCrypto"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting, canViewAccounting } from "@/lib/roleGuard"
import { UserRole } from "@/lib/generated/prisma/enums"
import { isValidEmail, isValidPgId } from "@/lib/validation"
import type { Prisma } from "@/lib/generated/prisma/client"
import type { ActionResult } from "./types"
import { assertFeature, featureGuard } from "@/lib/featureFlags"

const LIST_PATH = "/accounting/customers"

export type CustomerView = {
  id: number; name: string; abn: string | null; email: string | null; phone: string | null
  address: string | null; notes: string | null; isActive: boolean
}

const CustomerSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200, "Must be 200 characters or fewer"),
  abn: z.string().trim().transform((v) => v.replace(/\s/g, "")).refine((v) => v === "" || /^\d{11}$/.test(v), "ABN must be 11 digits"),
  email: z.string().trim().max(254, "Must be 254 characters or fewer").refine((v) => v === "" || isValidEmail(v), "Enter a valid email"),
  phone: z.string().trim().max(40, "Must be 40 characters or fewer"),
  address: z.string().trim().max(500, "Must be 500 characters or fewer"),
  notes: z.string().trim().max(2000, "Must be 2,000 characters or fewer"),
})


/** Validate customer form fields and return the encrypted Prisma payload. */
function parseCustomer(formData: FormData): { data: { name: string; abn: string | null; email: string | null; phone: string | null; address: string | null; notes: string | null } } | { error: string } {
  const get = (k: string) => String(formData.get(k) ?? "")
  const p = CustomerSchema.safeParse({ name: get("name"), abn: get("abn"), email: get("email"), phone: get("phone"), address: get("address"), notes: get("notes") })
  if (!p.success) return { error: p.error.issues[0]?.message ?? "Invalid customer" }
  const d = p.data
  return { data: { name: d.name, abn: d.abn || null, email: encryptOrNull(d.email), phone: encryptOrNull(d.phone), address: encryptOrNull(d.address), notes: encryptOrNull(d.notes) } }
}

const BUSY_ERROR = "Couldn't save the customer. Try again."

/**
 * Insert a customer and its CUSTOMER_CREATED audit row in one transaction, so neither commits without the other.
 * @param data validated, already-encrypted customer fields
 * @param uid acting user id (resolved before the transaction)
 * @param meta audit metadata (flags only, never PII)
 * @returns the created row
 */
async function createCustomerAudited(data: Prisma.CustomerCreateInput, uid: number | null, meta: Record<string, unknown>): Promise<{ id: number; name: string }> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.customer.create({ data })
    await logAuditGuardedTx(tx, uid, "CUSTOMER_CREATED", "Customer", row.id, meta)
    return row
  })
}

/** Create a saved outside customer (ADMIN | PASTOR). */
export async function createCustomer(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  const parsed = parseCustomer(formData)
  if ("error" in parsed) return parsed
  const uid = gate.actor
  try {
    await createCustomerAudited(parsed.data, uid, {})
  } catch (e) {
    const mapped = auditTxErrorResult(e, "createCustomer", BUSY_ERROR)
    if (mapped) return mapped
    throw e
  }
  revalidatePath(LIST_PATH)
  redirect(LIST_PATH)
}

/** Update a customer's details (ADMIN | PASTOR). Existing invoices keep their recipient snapshot. */
export async function updateCustomer(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Customer not found" }
  const parsed = parseCustomer(formData)
  if ("error" in parsed) return parsed
  const uid = gate.actor
  try {
    await prisma.$transaction(async (tx) => {
      await tx.customer.update({ where: { id }, data: parsed.data })
      await logAuditGuardedTx(tx, uid, "CUSTOMER_UPDATED", "Customer", id, {})
    })
  } catch (e) {
    return auditTxErrorResult(e, "updateCustomer", BUSY_ERROR) ?? { error: "Customer not found" }
  }
  revalidatePath(LIST_PATH)
  redirect(LIST_PATH)
}

/** Activate/deactivate a customer. Customers are never hard-deleted (invoices reference them). */
export async function setCustomerActive(id: number, isActive: boolean): Promise<{ error: string } | { success: string }> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Customer not found" }
  if (typeof isActive !== "boolean") return { error: "Invalid request" }
  const uid = gate.actor
  try {
    await prisma.$transaction(async (tx) => {
      await tx.customer.update({ where: { id }, data: { isActive } })
      await logAuditGuardedTx(tx, uid, "CUSTOMER_ACTIVE_SET", "Customer", id, { isActive })
    })
  } catch (e) {
    return auditTxErrorResult(e, "setCustomerActive", BUSY_ERROR) ?? { error: "Customer not found" }
  }
  revalidatePath(LIST_PATH)
  return { success: isActive ? "Customer reactivated" : "Customer deactivated" }
}

/** Quick-create from the invoice recipient picker; returns the new id + name. */
export async function createCustomerInline(input: { name: string; email: string; address: string }): Promise<{ id: number; name: string } | { error: string }> {
  const gate = await requireRole(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("invoices")
  if (off) return off
  const f = new FormData()
  f.set("name", input.name ?? ""); f.set("email", input.email ?? ""); f.set("address", input.address ?? "")
  const parsed = parseCustomer(f)
  if ("error" in parsed) return parsed
  let row: { id: number; name: string }
  try {
    row = await createCustomerAudited(parsed.data, gate.actor, { inline: true })
  } catch (e) {
    const mapped = auditTxErrorResult(e, "createCustomerInline", BUSY_ERROR)
    if (mapped) return mapped
    throw e
  }
  revalidatePath(LIST_PATH)
  return { id: row.id, name: row.name }
}

/** List customers for accounting viewers; AUDITOR gets names only (contact fields null, never decrypted). */
export async function listCustomers(opts: { includeInactive?: boolean } = {}): Promise<CustomerView[] | { error: string }> {
  const gate = await requireRoleOnly(canViewAccounting)
  if ("error" in gate) return gate
  const role = gate.session.user?.role
  const off = await featureGuard("invoices")
  if (off) return off
  const rows = await prisma.customer.findMany({
    where: opts.includeInactive ? {} : { isActive: true },
    orderBy: { name: "asc" },
  })
  const masked = role === UserRole.AUDITOR
  return rows.map((r) => ({
    id: r.id, name: r.name, abn: r.abn, isActive: r.isActive,
    email: masked ? null : decryptOrNull(r.email),
    phone: masked ? null : decryptOrNull(r.phone),
    address: masked ? null : decryptOrNull(r.address),
    notes: masked ? null : decryptOrNull(r.notes),
  }))
}

/** Load one customer decrypted for the edit form (ADMIN | PASTOR). */
export async function getCustomerForEdit(id: number): Promise<CustomerView | null> {
  const session = await auth()
  if (!canAccessAccounting(session?.user?.role)) return null
  await assertFeature("invoices")
  if (!isValidPgId(id)) return null
  const r = await prisma.customer.findUnique({ where: { id } })
  if (!r) return null
  return { id: r.id, name: r.name, abn: r.abn, isActive: r.isActive, email: decryptOrNull(r.email), phone: decryptOrNull(r.phone), address: decryptOrNull(r.address), notes: decryptOrNull(r.notes) }
}
