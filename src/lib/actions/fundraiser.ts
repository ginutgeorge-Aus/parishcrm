"use server"

import { randomInt } from "node:crypto"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { auth } from "@/auth"
import type { Session } from "next-auth"
import { CheckoutStatus, FundraiserPaymentMethod } from "@/lib/generated/prisma/enums"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { actorId } from "@/lib/actor"
import { logAudit } from "@/lib/audit"
import { AuditWriteError, AUDIT_FAILED_ERROR, logAuditGuardedTx } from "@/lib/auditGuard"
import { canManageFundraiser } from "@/lib/roleGuard"
import { featureGuard } from "@/lib/featureFlags"
import { assertNotDemo } from "@/lib/demoMode"
import { isP2002, isP2034, isRealCalendarDate, isValidEmail, isValidPgId, MONEY_DECIMAL_RE } from "@/lib/validation"
import { toCents, centsToNumber, fmtAUD } from "@/lib/formatting"
import { encrypt } from "@/lib/crypto"
import { entryTotals, FAMILY_SEARCH_LIMIT, FAMILY_SEARCH_MIN, MAX_OWED_CENTS } from "@/lib/fundraiserMath"
import { generateUniqueBankRef, mintEntryToken, NoFreeBankRefError } from "@/lib/fundraiserEntry"
import { ALREADY_RECORDED_ERROR } from "@/lib/fundraiserErrors"
import { serializableWrite } from "@/lib/serializableWrite"
// Value import (isolation-level enum) from the generated client, not @/lib/prisma:
// tests mock @/lib/prisma as `{ prisma }` and would lose the enum.
import { Prisma } from "@/lib/generated/prisma/client"
import { sendFundraiserReminderEmail } from "@/lib/email"
import { getChurchName } from "@/lib/emailTemplateStore"
import { getInvoiceSettings } from "@/lib/invoiceSettings"
import { getCardFeeConfig } from "@/lib/cardFeeSettings"
import { expireOpenFundraiserCheckouts, surchargeCentsFor } from "@/lib/fundraiserCheckout"
import { trustedBaseUrl } from "@/lib/trustedBaseUrl"
import { stripeConfigured } from "@/lib/stripe"
import { loadRecentlyRemindedIds, loadReminderCandidates, orderLeastRecentlyReminded, partitionReminders, planReminders, REMINDER_DEDUPE_MS, REMINDER_MAX_PER_RUN } from "@/lib/fundraiserReminders"
import { formatSydneyDate } from "@/lib/dates"
import { logger } from "@/lib/logger"
import { z } from "zod"
import { guardedAction } from "@/lib/guardedAction"
import type { ActionResult, ActionResultWithSuccess } from "./types"

const MAX_NAME = 120
const MAX_LABEL = 40
const MAX_PREFIX = 12
const NO_DELIVERY_PRICE = "This fundraiser has no delivery price"
const OWED_TOO_LARGE = { error: "Total owed is too large (max $999,999.99 per entry)" }

/**
 * Create or update the fundraiser of one event (one per event). Changing a
 * price only affects entries created afterwards: entries snapshot the price at
 * creation. `unitPrice` is the pickup price; `deliveryPrice` (optional) enables
 * a delivery option and cannot be cleared while delivery entries exist. The
 * delivery-entry check and the upsert run in one Serializable transaction, and
 * `addEntry` reads the prices Serializable too, so a delivery entry added
 * concurrently makes Postgres abort one side (retried) instead of leaving a
 * delivery entry on a fundraiser with no delivery price.
 *
 * @param eventId - Event id.
 * @param input - Fundraiser settings; `unitPrice` is a 2-dp decimal string > 0,
 *   `deliveryPrice` the same or ''/undefined for no delivery option.
 * @returns `{ error }` on failure, `undefined` on success.
 */
export async function saveFundraiser(
  eventId: number,
  input: { name: string; unitLabel: string; unitPrice: string; deliveryPrice?: string; refPrefix?: string },
): Promise<ActionResult> {
  const g = await guardManage()
  if ("error" in g) return g
  const { session } = g
  if (!isValidPgId(eventId)) return { error: "Invalid event" }

  const name = input.name.trim()
  if (!name || name.length > MAX_NAME) return { error: "Name is required (max 120 characters)" }
  const unitLabel = input.unitLabel.trim()
  if (!unitLabel || unitLabel.length > MAX_LABEL) return { error: "Unit label is required (max 40 characters)" }
  const unitPrice = input.unitPrice.trim()
  if (!MONEY_DECIMAL_RE.test(unitPrice)) {
    return { error: "Unit price must be a positive amount with at most 2 decimals" }
  }
  // Length check before toCents: a huge digit string would lose precision there.
  if (unitPrice.length > 12 || toCents(unitPrice) > MAX_OWED_CENTS) {
    return { error: "Unit price is too large (max $999,999.99)" }
  }
  if (!(toCents(unitPrice) > 0)) {
    return { error: "Unit price must be a positive amount with at most 2 decimals" }
  }
  const deliveryRaw = (input.deliveryPrice ?? "").trim()
  let deliveryPrice: string | null = null
  if (deliveryRaw) {
    if (!MONEY_DECIMAL_RE.test(deliveryRaw)) {
      return { error: "Delivery price must be a positive amount with at most 2 decimals" }
    }
    if (deliveryRaw.length > 12 || toCents(deliveryRaw) > MAX_OWED_CENTS) {
      return { error: "Delivery price is too large (max $999,999.99)" }
    }
    if (!(toCents(deliveryRaw) > 0)) {
      return { error: "Delivery price must be a positive amount with at most 2 decimals" }
    }
    deliveryPrice = deliveryRaw
  }
  const refPrefix = (input.refPrefix ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, MAX_PREFIX) || null

  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } })
  if (!event) return { error: "Event not found" }

  // Changing refPrefix does not alter bankRef values already issued to entries.
  const data = { name, unitLabel, unitPrice, deliveryPrice, refPrefix }
  // Delivery check, upsert and audit row commit together, Serializable
  // (security.md: logAuditTx for money).
  const saveErr = await serializableWrite<{ error: string } | undefined>(async (tx) => {
    if (deliveryPrice === null) {
      const existing = await tx.fundraiser.findUnique({ where: { eventId }, select: { id: true } })
      const deliveryCount = existing ? await tx.fundraiserEntry.count({ where: { fundraiserId: existing.id, delivery: true } }) : 0
      if (deliveryCount > 0) {
        return { error: `${deliveryCount} delivery ${deliveryCount === 1 ? "entry exists" : "entries exist"}. Switch them to pickup or delete them (entries with payments need their payments deleted first) before clearing the delivery price.` }
      }
    }
    const saved = await tx.fundraiser.upsert({
      where: { eventId },
      create: { eventId, ...data },
      update: data,
      select: { id: true },
    })
    await logAuditGuardedTx(tx, actorId(session), "FUNDRAISER_SAVE", "Fundraiser", saved.id, { eventId, unitPrice, deliveryPrice, unitLabel })
    return undefined
  }, BUSY).catch(auditFailedOrThrow)
  if (saveErr) return saveErr
  revalidatePath(`/events/${eventId}/fundraiser`)
  revalidatePath("/events")
  return undefined
}

const QUANTITY_RE = /^(?!0+$)\d{1,4}$/
const MAX_EMAIL = 254
const MAX_PHONE = 40
const MAX_NOTE = 500
const SUBMISSION_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/
/** Whole-transaction attempts for addEntry when a bankRef/publicToken collides. */
const MAX_ADD_ATTEMPTS = 5
/** Base wait before an addEntry retry; doubles per attempt, with full jitter. */
const ADD_BACKOFF_BASE_MS = 25

/**
 * Wait a jittered, exponentially growing delay before retrying a contended add,
 * so parallel adds that collided on the same bankRef do not retry in lockstep.
 * @param attempt - The attempt that just failed (1-based).
 */
function addBackoff(attempt: number): Promise<void> {
  // crypto.randomInt, not Math.random: jitter only, but keeps Sonar S2245 (weak PRNG) quiet without a suppression.
  const ms = randomInt(0, ADD_BACKOFF_BASE_MS * 2 ** (attempt - 1) + 1)
  return new Promise((resolve) => setTimeout(resolve, ms))
}
const BUSY = { error: "Busy, please try again" }
const AUDIT_FAILED = { error: AUDIT_FAILED_ERROR }

/**
 * `.catch` handler for a money-mutating transaction: an in-transaction audit
 * failure (`AuditWriteError`, the mutation rolled back) becomes the user-facing
 * `AUDIT_FAILED_ERROR`; anything else is rethrown.
 * @param e - Thrown value.
 * @returns `{ error: AUDIT_FAILED_ERROR }`
 */
function auditFailedOrThrow(e: unknown): { error: string } {
  if (e instanceof AuditWriteError) return AUDIT_FAILED
  throw e
}

type Guarded = { session: Session } | { error: string }

/**
 * Shared gate for fundraiser entry/payment mutations: demo block, manager
 * role, events feature flag.
 * @returns the session, or `{ error }` to return as-is
 */
async function guardManage(): Promise<Guarded> {
  const demo = assertNotDemo()
  if (demo) return demo
  const session = await auth()
  if (!session?.user || !canManageFundraiser(session.user.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  return { session }
}

/**
 * Revalidate the pages that show fundraiser rows/totals for an event.
 * @param eventId - Event id owning the fundraiser.
 */
function revalidateFundraiser(eventId: number): void {
  revalidatePath(`/events/${eventId}/fundraiser`)
  revalidatePath("/events")
}

/**
 * Take a row lock on one entry inside a transaction, serialising quantity
 * edits, deletes and payments against the same entry.
 * @param tx - Transaction client.
 * @param entryId - Entry id.
 * @returns true when the row exists (and is now locked)
 */
async function lockEntry(tx: Prisma.TransactionClient, entryId: number): Promise<boolean> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "FundraiserEntry" WHERE id = ${entryId} FOR UPDATE` // nosemgrep: crm-no-raw-sql
  return rows.length > 0
}

/**
 * Share-lock a family row and check it is live, inside the entry-creating
 * transaction. `archiveFamily` / `deleteFamily` update or delete that row, so
 * they wait for this transaction (or it waits for them and then sees the
 * archived/deleted state): an entry can never be added to a family archived
 * concurrently.
 * @param tx - Transaction client.
 * @param familyId - Family id.
 * @returns `{ error }` when missing or archived, null when live (and now locked)
 */
async function lockLiveFamily(tx: Prisma.TransactionClient, familyId: number): Promise<{ error: string } | null> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`SELECT "archivedAt" FROM "Family" WHERE id = ${familyId} FOR SHARE` // nosemgrep: crm-no-raw-sql
  if (rows.length === 0) return { error: "Family not found" }
  if (rows[0].archivedAt) return { error: "Family is archived" }
  return null
}

/**
 * Add a family (member) or an outside buyer to a fundraiser. Exactly one of
 * `familyId` / `outsideName` must be given. The pickup or delivery price (per
 * `delivery`) is snapshotted from the fundraiser; outside email/phone are
 * encrypted at rest. Each entry gets a CSPRNG public token and a unique bank
 * reference. A member entry share-locks the family row (`lockLiveFamily`), so
 * it cannot race `archiveFamily`. The audit row commits with the entry. The
 * prices are read inside the Serializable insert transaction, so a concurrent
 * `saveFundraiser` (price edit, delivery price cleared) cannot slip between the
 * read and the insert: Postgres aborts one side (P2034) and this side retries.
 *
 * @param fundraiserId - Fundraiser id.
 * @param input - Entry fields; `quantity` is a 1-4 digit positive integer string.
 * @returns `{ error }` on failure, `undefined` on success.
 */
export async function addEntry(
  fundraiserId: number,
  input: { familyId?: number; outsideName?: string; outsideEmail?: string; outsidePhone?: string; quantity: string; delivery?: boolean },
): Promise<ActionResult> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(fundraiserId)) return { error: "Invalid fundraiser" }

  const outsideName = (input.outsideName ?? "").trim()
  const hasFamily = input.familyId !== undefined && input.familyId !== null
  if (hasFamily === !!outsideName) return { error: "Choose a family or enter an outside name" }
  if (hasFamily && !isValidPgId(input.familyId as number)) return { error: "Invalid family" }
  if (outsideName.length > MAX_NAME) return { error: "Name is too long (max 120 characters)" }
  const quantityStr = (input.quantity ?? "").trim()
  if (!QUANTITY_RE.test(quantityStr)) return { error: "Quantity must be a whole number from 1 to 9999" }
  const quantity = Number.parseInt(quantityStr, 10)

  let outsideEmail: string | null = null
  let outsidePhone: string | null = null
  if (!hasFamily) {
    const email = (input.outsideEmail ?? "").trim()
    if (email && (email.length > MAX_EMAIL || !isValidEmail(email))) return { error: "Invalid email address" }
    const phone = (input.outsidePhone ?? "").trim()
    if (phone.length > MAX_PHONE) return { error: "Phone is too long" }
    outsideEmail = email ? encrypt(email) : null
    outsidePhone = phone ? encrypt(phone) : null
  }

  if (input.delivery !== undefined && typeof input.delivery !== "boolean") return { error: "Invalid delivery choice" }
  const delivery = input.delivery === true
  const familyId = hasFamily ? (input.familyId as number) : null

  const DUP = { error: "Already on this fundraiser" }
  const isDupFamily = async (db: Prisma.TransactionClient): Promise<boolean> =>
    familyId !== null &&
    !!(await db.fundraiserEntry.findUnique({
      where: { fundraiserId_familyId: { fundraiserId, familyId } },
      select: { id: true },
    }))

  for (let attempt = 1; attempt <= MAX_ADD_ATTEMPTS; attempt++) {
    try {
      const created = await prisma.$transaction(async (tx): Promise<{ error: string } | { id: number; eventId: number }> => {
        const fundraiser = await tx.fundraiser.findUnique({
          where: { id: fundraiserId },
          select: { id: true, eventId: true, unitPrice: true, deliveryPrice: true, refPrefix: true },
        })
        if (!fundraiser) return { error: "Fundraiser not found" }
        if (delivery && fundraiser.deliveryPrice === null) return { error: NO_DELIVERY_PRICE }
        const chosenPrice = delivery && fundraiser.deliveryPrice !== null ? fundraiser.deliveryPrice : fundraiser.unitPrice
        if (quantity * toCents(chosenPrice) > MAX_OWED_CENTS) return OWED_TOO_LARGE
        if (familyId !== null) {
          const famErr = await lockLiveFamily(tx, familyId)
          if (famErr) return famErr
        }
        if (await isDupFamily(tx)) return DUP
        const bankRef = await generateUniqueBankRef(tx, fundraiser.refPrefix)
        const entry = await tx.fundraiserEntry.create({
          data: {
            fundraiserId,
            familyId,
            outsideName: familyId === null ? outsideName : null,
            outsideEmail,
            outsidePhone,
            quantity,
            unitPrice: chosenPrice,
            delivery,
            publicToken: mintEntryToken(),
            bankRef,
          },
          select: { id: true },
        })
        await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_ENTRY_ADD", "FundraiserEntry", entry.id, {
          fundraiserId,
          familyId,
          outside: familyId === null,
          quantity,
          delivery,
        })
        return { id: entry.id, eventId: fundraiser.eventId }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      if ("error" in created) return created
      revalidateFundraiser(created.eventId)
      return undefined
    } catch (e) {
      if (e instanceof AuditWriteError) return AUDIT_FAILED
      if (e instanceof NoFreeBankRefError) return BUSY
      if (!isP2002(e) && !isP2034(e)) throw e
      // A serialization abort (e.g. a concurrent price edit) cannot be a duplicate family: back off, re-read, retry.
      if (isP2034(e)) {
        if (attempt < MAX_ADD_ATTEMPTS) await addBackoff(attempt)
        continue
      }
      // A concurrent add of the same family wins the unique index: report it.
      // Otherwise the collision was bankRef/publicToken: back off with jitter,
      // then retry with fresh values.
      if (await isDupFamily(prisma)) return DUP
      if (attempt < MAX_ADD_ATTEMPTS) await addBackoff(attempt)
    }
  }
  return BUSY
}

/**
 * Search live families by name for the add-entry picker, instead of sending
 * every family to the page. Families already on this fundraiser are left out
 * (addEntry would refuse them). Ids and names only.
 *
 * @param fundraiserId - Fundraiser id.
 * @param query - Name fragment; under 2 characters returns no results.
 * @returns up to 20 matches, ordered by name, or `{ error }`.
 */
export async function searchFundraiserFamilies(
  fundraiserId: number,
  query: string,
): Promise<{ error: string } | { families: { id: number; name: string }[] }> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(fundraiserId)) return { error: "Invalid fundraiser" }
  const q = typeof query === "string" ? query.trim().slice(0, MAX_NAME) : ""
  if (q.length < FAMILY_SEARCH_MIN) return { families: [] }
  const families = await prisma.family.findMany({
    where: {
      archivedAt: null,
      name: { contains: q, mode: "insensitive" },
      fundraiserEntries: { none: { fundraiserId } },
    },
    select: { id: true, name: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: FAMILY_SEARCH_LIMIT,
  })
  return { families }
}

/**
 * Change an entry's quantity. Rejected when the new total (quantity x the
 * entry's snapshotted unit price) would be below what is already paid. Runs
 * Serializable: a concurrent payment on the same entry makes Postgres SSI abort
 * one side (P2034), which `serializableWrite` retries against committed state.
 * This covers the Stripe webhook's ONLINE insert only because that transaction
 * also runs Serializable (`fundraiserWebhook.ts`). The FOR UPDATE row lock only
 * reduces those aborts; it is not the guarantee (the snapshot predates the wait).
 *
 * When the quantity changes, open card checkouts staged for the old amount are
 * expired (Stripe + staging row) after commit, best-effort, so the payer cannot
 * pay a stale amount; the next pay click stages a fresh session. A Stripe
 * failure there never fails the action (the sweep and the webhook's overpay
 * alert cover a session that slips through).
 *
 * @param entryId - Entry id.
 * @param quantity - 1-4 digit positive integer string.
 * @returns `{ error }` on failure; `undefined` on success; `{ success, warning }` when saved but stale card checkouts could not be closed.
 */
export async function updateEntryQuantity(entryId: number, quantity: string): Promise<ActionResultWithSuccess> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(entryId)) return { error: "Invalid entry" }
  const q = (quantity ?? "").trim()
  if (!QUANTITY_RE.test(q)) return { error: "Quantity must be a whole number from 1 to 9999" }
  const next = Number.parseInt(q, 10)

  const res = await serializableWrite<{ error: string } | { from: number; eventId: number }>(async (tx) => {
    if (!(await lockEntry(tx, entryId))) return { error: "Entry not found" }
    const entry = await tx.fundraiserEntry.findUnique({
      where: { id: entryId },
      select: { id: true, quantity: true, unitPrice: true, fundraiser: { select: { eventId: true } }, payments: { select: { amount: true } } },
    })
    if (!entry) return { error: "Entry not found" }
    const { paidCents } = entryTotals(entry, entry.payments)
    const newOwed = entryTotals({ quantity: next, unitPrice: entry.unitPrice }, []).owedCents
    if (!(newOwed >= paidCents)) return { error: "Quantity total is below the amount already paid" }
    if (newOwed > MAX_OWED_CENTS) return OWED_TOO_LARGE
    await tx.fundraiserEntry.update({ where: { id: entryId }, data: { quantity: next } })
    await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_ENTRY_QUANTITY", "FundraiserEntry", entryId, { from: entry.quantity, to: next })
    return { from: entry.quantity, eventId: entry.fundraiser.eventId }
  }, BUSY).catch(auditFailedOrThrow)
  if ("error" in res) return res
  const failed = res.from !== next && (await expireOpenFundraiserCheckouts(entryId)).failed
  revalidateFundraiser(res.eventId)
  return failed ? { success: "Quantity saved", warning: EXPIRY_WARNING } : undefined
}

/** Entry id argument for `updateEntryPrice`; refused with "Invalid entry". */
const entryIdArg = z.custom<number>((v) => typeof v === "number" && isValidPgId(v), { error: "Invalid entry" })
/** Price argument for `updateEntryPrice` (format checked in the handler). */
const priceArg = z.string({ error: "Invalid price" })

/**
 * Change an entry's unit price (a per-entry override of the snapshot taken when
 * the entry was added; the fundraiser's own price is untouched). Uses the same
 * money validation as `saveFundraiser`. Blocked (no reconciliation) when the
 * entry has any recorded payment or an open card checkout, so a price can never
 * silently change what someone paid against. Same Serializable + row-lock
 * discipline as `updateEntryQuantity`; the audit row (old and new price)
 * commits with the change. Totals derive from quantity x unitPrice at read
 * time, so they update on revalidation. No-op success when unchanged.
 * Switching pickup/delivery later (`updateEntryDelivery`) re-snapshots the
 * fundraiser's price and so replaces a price set here (documented behaviour).
 *
 * @param entryId - Entry id.
 * @param price - 2-dp positive decimal string, at most $999,999.99.
 * @returns `{ error }` on failure, `undefined` on success.
 */
export async function updateEntryPrice(entryId: number, price: string): Promise<ActionResult> {
  return guardedAction(
    {
      guard: canManageFundraiser,
      feature: "events",
      blockInDemo: true,
      args: z.tuple([entryIdArg, priceArg]),
    },
    [entryId, price],
    async ({ session }, [entryId, price]) => {
      const next = price.trim()
      if (!MONEY_DECIMAL_RE.test(next)) return { error: "Price must be a positive amount with at most 2 decimals" }
      // Length check before toCents: a huge digit string would lose precision there.
      if (next.length > 12 || toCents(next) > MAX_OWED_CENTS) return { error: "Price is too large (max $999,999.99)" }
      if (toCents(next) <= 0) return { error: "Price must be a positive amount with at most 2 decimals" }

      const res = await serializableWrite<{ error: string } | { eventId: number }>(async (tx) => {
        if (!(await lockEntry(tx, entryId))) return { error: "Entry not found" }
        const entry = await tx.fundraiserEntry.findUnique({
          where: { id: entryId },
          select: { id: true, quantity: true, unitPrice: true, fundraiser: { select: { eventId: true } }, payments: { select: { amount: true } } },
        })
        if (!entry) return { error: "Entry not found" }
        const eventId = entry.fundraiser.eventId
        if (toCents(next) === toCents(entry.unitPrice)) return { eventId }
        if (entry.payments.length > 0) {
          return { error: "Cannot change the price of an entry that has payments. Delete the payments first." }
        }
        if ((await tx.checkoutSession.count({ where: { fundraiserEntryId: entryId, status: CheckoutStatus.OPEN } })) > 0) {
          return { error: "Payment in progress" }
        }
        const newOwed = entryTotals({ quantity: entry.quantity, unitPrice: next }, []).owedCents
        if (newOwed > MAX_OWED_CENTS) return OWED_TOO_LARGE
        await tx.fundraiserEntry.update({ where: { id: entryId }, data: { unitPrice: (toCents(next) / 100).toFixed(2) } })
        await logAuditGuardedTx(tx, actorId(session), "FUNDRAISER_ENTRY_PRICE", "FundraiserEntry", entryId, {
          from: (toCents(entry.unitPrice) / 100).toFixed(2), to: (toCents(next) / 100).toFixed(2), quantity: entry.quantity,
        })
        return { eventId }
      }, BUSY).catch(auditFailedOrThrow)
      if ("error" in res) return res
      revalidateFundraiser(res.eventId)
      return undefined
    },
  )
}

/**
 * Switch an entry between pickup and delivery. Re-snapshots the entry's unit
 * price from the fundraiser's CURRENT price for the new choice. Rejected when
 * the entry already has recorded payments (the price would silently change what
 * they were paid against), when the new total is above the owed ceiling, or
 * when switching to delivery on a fundraiser with no delivery price. Same
 * Serializable + row-lock discipline as `updateEntryQuantity`; open card
 * checkouts staged for the old amount are expired after commit when the price
 * changed. No-op success when the choice is unchanged. The audit row commits
 * with the change.
 *
 * @param entryId - Entry id.
 * @param delivery - true for delivery, false for pickup.
 * @returns `{ error }` on failure; `undefined` on success; `{ success, warning }` when saved but stale card checkouts could not be closed.
 */
export async function updateEntryDelivery(entryId: number, delivery: boolean): Promise<ActionResultWithSuccess> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(entryId)) return { error: "Invalid entry" }
  if (typeof delivery !== "boolean") return { error: "Invalid delivery choice" }

  type Changed = { from: boolean; priceChanged: boolean; eventId: number }
  const res = await serializableWrite<{ error: string } | Changed>(async (tx) => {
    if (!(await lockEntry(tx, entryId))) return { error: "Entry not found" }
    const entry = await tx.fundraiserEntry.findUnique({
      where: { id: entryId },
      select: {
        id: true, quantity: true, unitPrice: true, delivery: true,
        fundraiser: { select: { eventId: true, unitPrice: true, deliveryPrice: true } },
        payments: { select: { amount: true } },
      },
    })
    if (!entry) return { error: "Entry not found" }
    const eventId = entry.fundraiser.eventId
    if (entry.delivery === delivery) return { from: entry.delivery, priceChanged: false, eventId }
    if (delivery && entry.fundraiser.deliveryPrice === null) return { error: NO_DELIVERY_PRICE }
    const price = delivery && entry.fundraiser.deliveryPrice !== null ? entry.fundraiser.deliveryPrice : entry.fundraiser.unitPrice
    if (entry.payments.length > 0) {
      return { error: "Cannot change delivery on an entry that has payments. Delete the payments first." }
    }
    const newOwed = entryTotals({ quantity: entry.quantity, unitPrice: price }, []).owedCents
    if (newOwed > MAX_OWED_CENTS) return OWED_TOO_LARGE
    await tx.fundraiserEntry.update({ where: { id: entryId }, data: { delivery, unitPrice: price } })
    await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_ENTRY_DELIVERY", "FundraiserEntry", entryId, {
      from: entry.delivery, to: delivery, priceFrom: String(entry.unitPrice), priceTo: String(price),
    })
    return { from: entry.delivery, priceChanged: toCents(price) !== toCents(entry.unitPrice), eventId }
  }, BUSY).catch(auditFailedOrThrow)
  if ("error" in res) return res
  if (res.from === delivery) return undefined
  const failed = res.priceChanged && (await expireOpenFundraiserCheckouts(entryId)).failed
  revalidateFundraiser(res.eventId)
  return failed ? { success: "Delivery saved", warning: EXPIRY_WARNING } : undefined
}

/**
 * Delete an entry. Rejected when any payment exists (delete payments first),
 * so money records are never cascaded away silently.
 *
 * @param entryId - Entry id.
 * @returns `{ error }` on failure, `undefined` on success.
 */
export async function deleteEntry(entryId: number): Promise<ActionResult> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(entryId)) return { error: "Invalid entry" }

  type Deleted = { entry: { fundraiserId: number; familyId: number | null; fundraiser: { eventId: number } } }
  const res = await serializableWrite<{ error: string } | Deleted>(async (tx) => {
    if (!(await lockEntry(tx, entryId))) return { error: "Entry not found" }
    const entry = await tx.fundraiserEntry.findUnique({
      where: { id: entryId },
      select: { id: true, fundraiserId: true, familyId: true, fundraiser: { select: { eventId: true } } },
    })
    if (!entry) return { error: "Entry not found" }
    if ((await tx.fundraiserPayment.count({ where: { entryId } })) > 0) {
      return { error: "Cannot delete an entry that has payments" }
    }
    // An open card checkout would land its webhook on a vanished entry.
    if ((await tx.checkoutSession.count({ where: { fundraiserEntryId: entryId, status: CheckoutStatus.OPEN } })) > 0) {
      return { error: "Payment in progress" }
    }
    await tx.fundraiserEntry.delete({ where: { id: entryId } })
    await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_ENTRY_DELETE", "FundraiserEntry", entryId, {
      fundraiserId: entry.fundraiserId,
      familyId: entry.familyId,
    })
    return { entry }
  }, BUSY).catch(auditFailedOrThrow)
  if ("error" in res) return res
  revalidateFundraiser(res.entry.fundraiser.eventId)
  return undefined
}

/** Non-blocking caveat when closing stale card checkouts failed after a payment change (already audited and logged). */
const EXPIRY_WARNING = "Saved, but open card payment links could not be closed and may still be payable at the old amount. Check Stripe or retry."

/**
 * Record a manual (cash or bank) part payment against an entry. ONLINE
 * payments are written only by the Stripe webhook.
 *
 * Idempotent per `submissionKey`: stored as `stripePaymentRef =
 * "manual:<key>"` (unique), and checked BEFORE the remaining-balance check, so
 * a double-click returns success without a second row instead of failing as
 * "Exceeds remaining balance". Runs Serializable: correctness against a
 * concurrent payment/quantity edit comes from SSI aborts (P2034) retried by
 * `serializableWrite` (the webhook's ONLINE insert runs Serializable too, which
 * SSI needs); the FOR UPDATE row lock only reduces aborts. A concurrent twin that loses on the unique index is also treated as success.
 *
 * @param entryId - Entry id.
 * @param input - `amount` 2-dp decimal string > 0 and <= remaining; `paidAt` YYYY-MM-DD.
 * @returns `{ error }` on failure; `undefined` on success (including a repeat);
 *   `{ success, warning }` when saved but stale card checkouts could not be closed.
 */
export async function recordPayment(
  entryId: number,
  input: { amount: string; method: "CASH" | "BANK"; paidAt: string; note?: string; submissionKey: string },
): Promise<ActionResultWithSuccess> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(entryId)) return { error: "Invalid entry" }
  const amount = (input.amount ?? "").trim()
  if (!MONEY_DECIMAL_RE.test(amount)) return { error: "Amount must be a number with at most 2 decimals" }
  const amountCents = toCents(amount)
  if (!(amountCents > 0)) return { error: "Amount must be greater than zero" }
  if (input.method !== "CASH" && input.method !== "BANK") return { error: "Invalid payment method" }
  const paidAtStr = (input.paidAt ?? "").trim()
  if (!isRealCalendarDate(paidAtStr)) return { error: "Invalid payment date" }
  const note = (input.note ?? "").trim()
  if (note.length > MAX_NOTE) return { error: "Note is too long (max 500 characters)" }
  if (!SUBMISSION_KEY_RE.test(input.submissionKey ?? "")) return { error: "Invalid submission" }
  const ref = `manual:${input.submissionKey}`
  const method = input.method

  /**
   * Resolve an existing row for this key: same entry and same amount/method/date/note
   * = idempotent repeat; same key with different values (an edited retry after
   * a thrown first call that committed) = error, never a silent no-op.
   */
  const repeatOf = (
    existing: { entryId: number; amount: Prisma.Decimal; method: string; paidAt: Date; note: string | null } | null,
  ): ActionResult | null => {
    if (!existing) return null
    if (existing.entryId !== entryId) return { error: "Invalid submission" }
    const same =
      toCents(existing.amount.toFixed(2)) === amountCents &&
      existing.method === method &&
      (existing.note ?? "") === note &&
      existing.paidAt.toISOString().slice(0, 10) === paidAtStr
    return same ? undefined : { error: ALREADY_RECORDED_ERROR }
  }
  const REPEAT_SELECT = { entryId: true, amount: true, method: true, paidAt: true, note: true } as const

  type Recorded = { error: string } | { repeat: true } | { id: number; eventId: number }
  let res: Recorded
  try {
    res = await serializableWrite<Recorded>(async (tx) => {
      if (!(await lockEntry(tx, entryId))) return { error: "Entry not found" }
      // Key check first: a repeat must not be judged against the balance it already consumed.
      const prior = repeatOf(await tx.fundraiserPayment.findUnique({ where: { stripePaymentRef: ref }, select: REPEAT_SELECT }))
      if (prior) return prior
      if (prior === undefined) return { repeat: true as const }
      const entry = await tx.fundraiserEntry.findUnique({
        where: { id: entryId },
        select: { quantity: true, unitPrice: true, fundraiser: { select: { eventId: true } }, payments: { select: { amount: true } } },
      })
      if (!entry) return { error: "Entry not found" }
      const { remainingCents } = entryTotals(entry, entry.payments)
      if (!(amountCents <= remainingCents)) return { error: "Exceeds remaining balance" }
      const created = await tx.fundraiserPayment.create({
        data: {
          entryId,
          amount,
          method,
          paidAt: new Date(`${paidAtStr}T00:00:00.000Z`),
          note: note || null,
          stripePaymentRef: ref,
          recordedById: actorId(g.session),
        },
        select: { id: true },
      })
      await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_PAYMENT_ADD", "FundraiserPayment", created.id, { entryId, amount, method, paidAt: paidAtStr })
      return { id: created.id, eventId: entry.fundraiser.eventId }
    }, BUSY)
  } catch (e) {
    if (e instanceof AuditWriteError) return AUDIT_FAILED
    if (!isP2002(e)) throw e
    // A concurrent twin committed the same key between our check and insert.
    const prior = repeatOf(await prisma.fundraiserPayment.findUnique({ where: { stripePaymentRef: ref }, select: REPEAT_SELECT }))
    if (prior === null) throw e
    return prior
  }
  if ("error" in res) return res
  if ("repeat" in res) return undefined
  // AUD-4-20: a card page priced for the old balance must not stay payable.
  const { failed } = await expireOpenFundraiserCheckouts(entryId)
  revalidateFundraiser(res.eventId)
  return failed ? { success: "Payment recorded", warning: EXPIRY_WARNING } : undefined
}

/**
 * Delete one fundraiser payment; the audit row keeps its amount and method.
 * The delete and its audit row commit together: the audit row is the only record
 * of the removed money, so an audit failure rolls the delete back.
 *
 * @param paymentId - Payment id.
 * @returns `{ error }` on failure; `undefined` on success; `{ success, warning }`
 *   when deleted but stale card checkouts could not be closed.
 */
export async function deletePayment(paymentId: number): Promise<ActionResultWithSuccess> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(paymentId)) return { error: "Invalid payment" }
  const payment = await prisma.fundraiserPayment.findUnique({
    where: { id: paymentId },
    select: { id: true, entryId: true, amount: true, method: true, entry: { select: { fundraiser: { select: { eventId: true } } } } },
  })
  if (!payment) return { error: "Payment not found" }
  // Stripe-captured money is refunded in Stripe; deleting the row here would
  // desync the ledger and let a webhook replay re-insert it.
  if (payment.method === FundraiserPaymentMethod.ONLINE) return { error: "Online payments must be refunded in Stripe" }
  const deleted = await prisma.$transaction(async (tx) => {
    // Same row lock as recordPayment/checkout creation: a checkout cannot be priced between this delete and the expiry below.
    if (!(await lockEntry(tx, payment.entryId))) return { error: "Entry not found" }
    // deleteMany: a concurrent double-delete gets "not found" instead of a P2025 throw.
    const { count } = await tx.fundraiserPayment.deleteMany({ where: { id: paymentId } })
    if (count === 0) return false
    await logAuditGuardedTx(tx, actorId(g.session), "FUNDRAISER_PAYMENT_DELETE", "FundraiserPayment", paymentId, {
      entryId: payment.entryId,
      amount: payment.amount.toFixed(2),
      method: payment.method,
    })
    return true
  }).catch(auditFailedOrThrow)
  if (typeof deleted === "object") return deleted
  if (!deleted) return { error: "Payment not found" }
  // AUD-4-20: balance changed, so close any open card page priced for the old one.
  const { failed } = await expireOpenFundraiserCheckouts(payment.entryId)
  revalidateFundraiser(payment.entry.fundraiser.eventId)
  return failed ? { success: "Payment deleted", warning: EXPIRY_WARNING } : undefined
}

/** Counts for the send-reminders confirm dialog, or an error. */
export type ReminderPlanResult =
  | { error: string }
  | { sendable: number; skippedNoEmail: number; skippedRecent: number; deferred: number; dedupeMinutes: number; lastSentAt: string | null }

/**
 * Load the send-reminders preview (who would be emailed). Called lazily when
 * the dialog opens, so the fundraiser page does not decrypt every entry's
 * email on each render. Read-only: managers only, events feature on.
 *
 * @param fundraiserId - Fundraiser id.
 * @returns counts plus the last-sent date label (configured timezone), or `{ error }`.
 */
export async function getReminderPlan(fundraiserId: number): Promise<ReminderPlanResult> {
  const session = await auth()
  if (!session?.user || !canManageFundraiser(session.user.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(fundraiserId)) return { error: "Invalid fundraiser" }
  const plan = await planReminders(fundraiserId)
  return {
    sendable: plan.sendable,
    skippedNoEmail: plan.skippedNoEmail,
    skippedRecent: plan.skippedRecent,
    deferred: plan.deferred,
    dedupeMinutes: Math.max(1, Math.round(REMINDER_DEDUPE_MS / 60_000)),
    lastSentAt: plan.lastSentAt ? formatSydneyDate(plan.lastSentAt) : null,
  }
}

/** Result of a reminder run: counts, or an error. */
export type SendRemindersResult =
  | { error: string }
  | { sent: number; failed: number; skippedNoEmail: number; skippedRecent: number; deferred: number }

/** No new chunk starts after this long, keeping the run inside the request timeout. */
const REMINDER_TIME_BUDGET_MS = 45_000
const CLAIM_BUSY = { error: "busy" }
/** Reminders sent in parallel per chunk (claim tx + SMTP + status update each). */
const REMINDER_CONCURRENCY = 5

/**
 * Atomically claim the right to remind one entry. Inside a Serializable
 * transaction: if a PENDING or SUCCESS send row for the entry exists within
 * `REMINDER_DEDUPE_MS`, give up; otherwise insert a PENDING row. Two concurrent
 * claims both read the empty range and both insert into it, so Postgres SSI
 * aborts one (P2034); `serializableWrite` re-runs it, it now sees the winner's
 * row and gives up. No unique constraint or schema change needed.
 * @param entryId - Entry to remind.
 * @param sentTo - Encrypted recipient email.
 * @param sentById - Acting user id.
 * @returns the claimed send row id; "recent" when reminded within the window;
 *   "busy" when serialization conflicts outlasted the retries (nothing claimed:
 *   parallel claims on different entries can conflict on shared index pages)
 */
async function claimReminder(entryId: number, sentTo: string, sentById: number): Promise<number | "recent" | "busy"> {
  const since = new Date(Date.now() - REMINDER_DEDUPE_MS)
  const res = await serializableWrite<{ id: number } | null>(async (tx) => {
    const recent = await tx.fundraiserReminderSend.count({
      where: { entryId, sentAt: { gte: since }, status: { in: [SendOutcome.PENDING, SendOutcome.SUCCESS] } },
    })
    if (recent > 0) return null
    return tx.fundraiserReminderSend.create({
      data: { entryId, sentTo, sentById, status: SendOutcome.PENDING },
      select: { id: true },
    })
  }, CLAIM_BUSY)
  if (res === null) return "recent"
  return "id" in res ? res.id : "busy"
}

/**
 * Send a payment reminder to every entry that still owes money and has a
 * reachable, consenting email. Each attempt first claims a PENDING
 * FundraiserReminderSend row (encrypted recipient; see `claimReminder`), skipping
 * entries reminded within `REMINDER_DEDUPE_MS`, then marks it SUCCESS or FAILED.
 * Entries are processed in chunks of `REMINDER_CONCURRENCY` in parallel. A run
 * emails at most `REMINDER_MAX_PER_RUN` entries and starts no new chunk after
 * `REMINDER_TIME_BUDGET_MS`; the rest are returned as `deferred` for another run.
 * Recently reminded entries are filtered out before the cap is applied.
 * One failure never aborts the rest. Audited once with counts. Raw mail errors are never logged or stored (they embed the address).
 *
 * @param fundraiserId - Fundraiser id.
 * @returns `{ error }`, or the sent / failed / skippedNoEmail / skippedRecent / deferred counts.
 */
export async function sendFundraiserReminders(fundraiserId: number): Promise<SendRemindersResult> {
  const g = await guardManage()
  if ("error" in g) return g
  if (!isValidPgId(fundraiserId)) return { error: "Invalid fundraiser" }
  const sentById = Number.parseInt(g.session.user.id ?? "", 10)
  if (Number.isNaN(sentById)) return { error: "Unauthorized" }
  // The time budget covers the whole request, including the candidate load.
  const startedAt = Date.now()

  const loaded = await loadReminderCandidates(fundraiserId)
  if (!loaded) return { error: "Fundraiser not found" }
  const { fundraiser, candidates } = loaded

  // The pay link is only offered when Stripe is configured and the event takes online payments.
  const base = trustedBaseUrl() ?? ""
  let origin: string | null = null
  try { origin = new URL(base).origin } catch { origin = null }
  const online = stripeConfigured() && fundraiser.event.onlinePaymentEnabled && origin !== null
  const [churchName, invoice, fee, recentIds] = await Promise.all([
    getChurchName(),
    getInvoiceSettings(),
    fundraiser.event.passCardFee && online ? getCardFeeConfig() : Promise.resolve(null),
    loadRecentlyRemindedIds(fundraiserId),
  ])
  // Without a pay link the bank details are the only way to pay: never send a
  // reminder that tells the recipient to pay but not how.
  if (!online && !invoice.paymentDetails.trim()) {
    return { error: "Set payment details in Invoice settings first: online payment is unavailable, so reminders need bank details" }
  }

  let sent = 0
  let failed = 0
  let skippedNoEmail = 0
  let skippedRecent = 0
  let deferred = 0
  const money = (cents: number) => fmtAUD(centsToNumber(cents))
  type Due = (typeof candidates)[number] & { recipient: string }
  const busy: Due[] = []

  /**
   * Claim, send and record one reminder. Never throws: every outcome is
   * counted, so one failure never aborts the rest of the run. A contended
   * ("busy") claim is queued for a sequential retry after the parallel chunks;
   * on that final try it counts as failed, never as "recently reminded".
   * @param c - Candidate with a recipient and a positive balance.
   * @param final - True on the sequential retry pass.
   */
  const remindOne = async (c: Due, final = false): Promise<void> => {
    let claimId: number | "recent" | "busy"
    try {
      claimId = await claimReminder(c.entryId, encrypt(c.recipient), sentById)
    } catch {
      // Cannot record the attempt: do not send untracked (it could not be deduped).
      logger.error("[fundraiser-reminder] failed to claim send", { entryId: c.entryId })
      failed++
      return
    }
    if (claimId === "recent") { skippedRecent++; return }
    if (claimId === "busy") {
      if (final) {
        logger.error("[fundraiser-reminder] claim still contended after retry", { entryId: c.entryId })
        failed++
      } else {
        busy.push(c)
      }
      return
    }
    const feeCents = fee ? surchargeCentsFor(c.remainingCents, fee) : 0
    let status: typeof SendOutcome.SUCCESS | typeof SendOutcome.FAILED = SendOutcome.SUCCESS
    let errorMessage: string | undefined
    try {
      await sendFundraiserReminderEmail(c.recipient, {
        churchName,
        eventTitle: fundraiser.event.title,
        name: c.name,
        quantity: c.quantity,
        unitLabel: fundraiser.unitLabel,
        unitPrice: money(toCents(c.unitPrice)),
        owed: money(c.owedCents),
        paid: money(c.paidCents),
        remaining: money(c.remainingCents),
        payUrl: online ? `${origin}/pay/fundraiser/${c.publicToken}` : null,
        cardFee: fee ? money(feeCents) : null,
        // Empty payment details: omit the bank-transfer section (card link only).
        bankDetails: invoice.paymentDetails.trim() ? invoice.paymentDetails : null,
        bankRef: c.bankRef,
      })
      sent++
    } catch {
      status = SendOutcome.FAILED
      errorMessage = "Email delivery failed"
      failed++
      logger.error("[fundraiser-reminder] send failed", { entryId: c.entryId })
    }
    // A tracking-write failure must not abort the batch or turn a delivered email into a failure.
    // The row stays PENDING then, which still blocks a resend within the window.
    try {
      await prisma.fundraiserReminderSend.update({ where: { id: claimId }, data: { status, errorMessage } })
    } catch {
      logger.error("[fundraiser-reminder] failed to persist send row", { entryId: c.entryId })
    }
  }

  // Pre-filter recently reminded entries (shared with planReminders) so they do
  // not burn cap slots; claimReminder stays the atomic race guard.
  const split = partitionReminders(candidates, recentIds)
  // Only a capped run needs ordering: rotate so deferred entries go first next time.
  const due: Due[] = split.due.length > REMINDER_MAX_PER_RUN ? await orderLeastRecentlyReminded(fundraiserId, split.due) : split.due
  skippedNoEmail = split.skippedNoEmail
  skippedRecent = split.skippedRecent
  // Bounded concurrency: a few hundred entries finish within the request
  // timeout without opening hundreds of SMTP connections / DB transactions.
  const overBudget = () => Date.now() - startedAt > REMINDER_TIME_BUDGET_MS
  const batch = due.slice(0, REMINDER_MAX_PER_RUN)
  deferred = due.length - batch.length
  for (let i = 0; i < batch.length; i += REMINDER_CONCURRENCY) {
    if (overBudget()) {
      deferred += batch.length - i
      break
    }
    await Promise.all(batch.slice(i, i + REMINDER_CONCURRENCY).map((c) => remindOne(c)))
  }
  // Contended claims: retry one at a time (no parallel claims left to conflict
  // with). Same time budget: a claim never written is safe to defer.
  for (let i = 0; i < busy.length; i++) {
    if (overBudget()) {
      deferred += busy.length - i
      break
    }
    await remindOne(busy[i], true)
  }

  // Audit-only batch summary (emails sent; per-entry send rows are tracked in FundraiserReminderSend), no paired audited mutation.
  await logAudit(actorId(g.session), "FUNDRAISER_REMINDERS_SENT", "Fundraiser", fundraiserId, { sent, failed, skippedNoEmail, skippedRecent, deferred })
  revalidateFundraiser(fundraiser.eventId)
  return { sent, failed, skippedNoEmail, skippedRecent, deferred }
}
