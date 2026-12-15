"use server"

import { LATE_CLAIMABLE_WHERE, payNowLateClaimableWhere } from "@/lib/checkoutSweep"
import { requireRole } from "@/lib/requireRole"
import { logger } from "@/lib/logger"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { canEdit, isAdmin } from "@/lib/roleGuard"
import { syncEventToWebsite, syncEventDeletion, resyncAllEvents, WEBSITE_SYNC_WARNING } from "@/lib/websiteSync"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, auditTxErrorResult, AuditWriteError, auditWriteFailedResult, runAuditedWrite } from "@/lib/auditGuard"
import { parseOptimisticEditVersion, parseOptimisticUpdatedAt, isValidPgId, isP2034 } from "@/lib/validation"
import { Prisma } from "@/lib/generated/prisma/client"
import { EventImageKind } from "@/lib/generated/prisma/enums"
import {
  parseEventForm,
  eventData,
  parseImageUpload,
  applyImageOp,
  TICKET_TYPE_IN_USE,
  CAPACITY_BELOW_SOLD,
  StaleEventError,
  shouldRearmReminder,
} from "./eventForm"

import type { ActionResult, ActionResultWithSuccess } from "./types"
import { toCents } from "@/lib/formatting"
import { featureGuard } from "@/lib/featureFlags"
import { stripeConfigured } from "@/lib/stripe"
import { paidEventLacksPaymentMethod, paidEventPaymentError } from "@/lib/eventPaymentRule"
import { serializationBackoffMs } from "@/lib/serializableWrite"

/** Error shown when a save would leave a published event without a slug. */
const SLUG_REQUIRED_WHILE_PUBLISHED = "Slug can't be removed while the event is published. Unpublish first."
/** Internal marker thrown inside the update txn when the slug/published guard rejects the write. */
const PUBLISHED_SLUG_GUARD = "PUBLISHED_SLUG_GUARD"
const PUBLISHED_PAYMENT_GUARD = "PUBLISHED_PAYMENT_GUARD"
/** Name of the DB CHECK constraint backing the published-requires-slug invariant. */
const PUBLISHED_SLUG_CONSTRAINT = "Event_published_requires_slug"

/** Create an event. Editors only. */
export async function createEvent(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off

  const result = parseEventForm(formData)
  if ("error" in result) return { error: result.error }
  const { parsed, ticketTypes, customQuestions, organizers, tiers } = result

  const banner = await parseImageUpload(formData, "banner")
  if ("error" in banner) return { error: banner.error }
  const poster = await parseImageUpload(formData, "poster")
  if ("error" in poster) return { error: poster.error }

  let newEventId: number
  try {
    // The EVENT_CREATED audit row commits in the same transaction as the event row (audit failure rolls the create back).
    const event = await prisma.$transaction(async (tx) => {
      const created = await tx.event.create({
        data: {
          ...eventData(parsed, tiers),
          customQuestions: customQuestions.length > 0 ? customQuestions : undefined,
          organizers: organizers.length > 0 ? organizers : undefined,
          ticketTypes: ticketTypes.length > 0
            ? { create: ticketTypes.map(({ name, price, capacity, countsTowardWaiver }) => ({ name, price, capacity, countsTowardWaiver })) }
            : undefined,
        },
      })
      await logAuditGuardedTx(tx, gate.actor, "EVENT_CREATED", "Event", created.id, { slug: parsed.slug })
      return created
    })
    newEventId = event.id
    // Intentionally non-atomic with event.create (brief-mandated): images are
    // applied via `prisma` right after the row (and its audit row) exists, not wrapped in a shared
    // transaction. This asymmetry with updateEvent (which applies inside its
    // $transaction after the StaleEventError guard) is deliberate, not an oversight.
    await applyImageOp(prisma, event.id, EventImageKind.BANNER, banner)
    await applyImageOp(prisma, event.id, EventImageKind.POSTER, poster)
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "createEvent", "Another change was in progress. Please try again.")
    if (audited) return audited
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes("Unique constraint")) return { error: "Slug already in use" }
    throw e
  }

  const sync = await syncEventToWebsite(newEventId)
  // Without this, the new event can be missing from the /events list until a
  // hard reload — updateEvent/deleteEvent/publishEvent all revalidate "/events"
  // but createEvent never did.
  revalidatePath("/events")
  redirect(`/events/${newEventId}/edit${sync.ok ? "" : "?sync=failed"}`)
}

/**
 * True when the submitted ticket rows differ in price from the stored ones,
 * matched by ticket ID. A row with no stored match (new or foreign id), a
 * different row count, or a changed price counts as changed; pure reordering
 * does not. Prices compare as integer cents, never Number().
 */
function ticketPricesChanged(
  existing: { id: number; price: { toString(): string } }[],
  submitted: { id: number | null; price: string }[],
): boolean {
  if (existing.length !== submitted.length) return true
  const oldCents = new Map(existing.map((t) => [t.id, toCents(t.price)]))
  return submitted.some((t) => t.id === null || oldCents.get(t.id) !== toCents(t.price))
}

/** Update an event. Editors only. */
export async function updateEvent(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }

  const result = parseEventForm(formData)
  if ("error" in result) return { error: result.error }
  const { parsed, ticketTypes, customQuestions, organizers, tiers } = result

  const banner = await parseImageUpload(formData, "banner")
  if ("error" in banner) return { error: banner.error }
  const poster = await parseImageUpload(formData, "poster")
  if ("error" in poster) return { error: poster.error }

  // Existence check: a non-existent id would otherwise surface a raw
  // Prisma P2025 as an unhandled 500.
  const exists = await prisma.event.findUnique({ where: { id }, select: {
    id: true, isPublished: true,
    bankBsb: true, bankAccount: true, onlinePaymentEnabled: true,
    tieredPricingEnabled: true, familyPricingTiers: true,
    ticketTypes: { select: { id: true, price: true } },
  } })
  if (!exists) return { error: "Event not found" }
  // A published event is reachable at /e/<slug>; clearing the slug would 404 it.
  if (exists.isPublished && !parsed.slug) return { error: SLUG_REQUIRED_WHILE_PUBLISHED }
  // A published paid event must keep a way to pay; drafts may stay incomplete.
  // Only enforced when this save touches payment fields or would break a
  // compliant event, so an unrelated edit (title typo) on a legacy
  // non-compliant event still saves.
  const stripeOk = stripeConfigured()
  /**
   * True when the submitted payment config leaves a paid event with no way to pay.
   * Shared by the pre-check and the in-transaction recheck for a concurrent publish.
   */
  const submittedLacksPayment = () => paidEventLacksPaymentMethod({
    ticketPrices: ticketTypes.map((t) => t.price),
    tierPrices: tiers,
    tieredPricingEnabled: parsed.tieredPricingEnabled,
    onlinePaymentEnabled: parsed.onlinePaymentEnabled,
    stripeConfigured: stripeOk,
    bankBsb: parsed.bankBsb,
    bankAccount: parsed.bankAccount,
  })
  if (exists.isPublished) {
    const oldTiers = Array.isArray(exists.familyPricingTiers)
      ? exists.familyPricingTiers.filter((t): t is number => typeof t === "number")
      : []
    if (submittedLacksPayment()) {
      const lackedBefore = paidEventLacksPaymentMethod({
        ticketPrices: exists.ticketTypes.map((t) => t.price),
        tierPrices: oldTiers,
        tieredPricingEnabled: exists.tieredPricingEnabled,
        onlinePaymentEnabled: exists.onlinePaymentEnabled,
        stripeConfigured: stripeOk,
        bankBsb: exists.bankBsb,
        bankAccount: exists.bankAccount,
      })
      // Compare per ticket ID (not sorted price lists): swapping two tickets'
      // prices keeps the sorted lists equal but changes what each ticket costs.
      const paymentFieldsChanged =
        ticketPricesChanged(exists.ticketTypes, ticketTypes) ||
        exists.tieredPricingEnabled !== parsed.tieredPricingEnabled ||
        (parsed.tieredPricingEnabled && (oldTiers.length !== tiers.length || oldTiers.some((p, i) => p !== tiers[i]))) ||
        exists.onlinePaymentEnabled !== parsed.onlinePaymentEnabled ||
        (exists.bankBsb ?? "") !== (parsed.bankBsb ?? "") ||
        (exists.bankAccount ?? "") !== (parsed.bankAccount ?? "")
      if (!lackedBefore || paymentFieldsChanged) return { error: paidEventPaymentError(parsed.onlinePaymentEnabled, stripeOk) }
    }
  }

  // Optimistic concurrency: the edit form submits the row's last-seen
  // editVersion. Guard the write on it so two editors saving the same event
  // can't silently clobber each other — a mismatch matches 0 rows and the
  // caller is told to reload. Same pattern as person.ts::updatePerson.
  const seenVersion = parseOptimisticEditVersion(formData)
  // A form opened before the editVersion deploy only carries updatedAt: keep guarding on it.
  const legacySeenAt = seenVersion === null ? parseOptimisticUpdatedAt(formData) : null

  const newData = eventData(parsed, tiers)

  // Captured inside the $transaction callback and read there when the audit row is written;
  // a retried attempt reassigns it, so the committed attempt's value is the one audited.
  let removedTicketTypeIds: number[] = []
  // The capacity-below-sold guard aggregates sold quantity then writes the lower
  // cap; a registration committed between those steps could consume a seat under
  // the old limit and leave the new cap below the true sold total. Run
  // the whole edit Serializable so it conflicts (P2034) with the equally
  // Serializable public registration txn (eventRegistrationPersist.ts) and retry.
  const MAX_TX_ATTEMPTS = 3
  for (let attempt = 1; ; attempt++) {
   try {
    // Diff ticket types instead of delete-all + recreate: existing rows
    // keep their ids so RegistrationItem FKs and unitPrice snapshots survive.
    await prisma.$transaction(async (tx) => {
      const existing = await tx.ticketType.findMany({
        where: { eventId: id },
        select: { id: true, capacity: true },
      })
      const existingIds = new Set(existing.map((t) => t.id))
      // Ids not belonging to this event are treated as new rows (IDOR guard).
      const keeps = ticketTypes.filter(
        (t): t is typeof t & { id: number } => t.id !== null && existingIds.has(t.id)
      )
      const creates = ticketTypes.filter((t) => t.id === null || !existingIds.has(t.id))
      const keptIds = new Set(keeps.map((t) => t.id))
      const removedIds = [...existingIds].filter((tid) => !keptIds.has(tid))
      removedTicketTypeIds = removedIds

      if (removedIds.length > 0) {
        const refs = await tx.registrationItem.count({
          where: { ticketTypeId: { in: removedIds } },
        })
        // Throw (not return) so the transaction rolls back.
        if (refs > 0) throw new Error(TICKET_TYPE_IN_USE)
        await tx.ticketType.deleteMany({ where: { id: { in: removedIds } } })
      }
      // Capacity lowered below already-sold quantity hides over-sold state and
      // corrupts the public capacity check. Only checked when the cap
      // tightens — an already over-sold but untouched value stays editable.
      const oldCapacityById = new Map(existing.map((t) => [t.id, t.capacity]))
      const tightened = keeps.filter((t) => {
        const oldCap = oldCapacityById.get(t.id) ?? null
        return t.capacity !== null && (oldCap === null || t.capacity < oldCap)
      })
      if (tightened.length > 0) {
        // One aggregate query for all tightened ticket types instead of one
        // per type — same shape as pettyCashImport.ts's batched writes.
        const sums = await tx.registrationItem.groupBy({
          by: ["ticketTypeId"],
          // Exclude CANCELLED registrations — a cancelled ticket frees
          // its seat, so counting it would wrongly block a valid capacity
          // reduction. Mirrors the public capacity re-check (eventRegistration.ts).
          where: {
            ticketTypeId: { in: tightened.map((t) => t.id) },
            registration: { paymentStatus: { not: "CANCELLED" } },
          },
          _sum: { quantity: true },
        })
        const soldById = new Map(sums.map((s) => [s.ticketTypeId, s._sum.quantity ?? 0]))
        for (const t of tightened) {
          const sold = soldById.get(t.id) ?? 0
          if (t.capacity! < sold) throw new Error(`${CAPACITY_BELOW_SOLD}:${String(sold)}:${t.name}`)
        }
      }
      for (const t of keeps) {
        await tx.ticketType.update({
          where: { id: t.id },
          data: { name: t.name, price: t.price, capacity: t.capacity, countsTowardWaiver: t.countsTowardWaiver },
        })
      }
      if (creates.length > 0) {
        await tx.ticketType.createMany({
          data: creates.map((t) => ({ eventId: id, name: t.name, price: t.price, capacity: t.capacity, countsTowardWaiver: t.countsTowardWaiver })),
        })
      }
      // The reminder marker is per event row, not per date. Moving the event or
      // changing the lead time re-arms it, or the new date never gets a
      // reminder. Skipped when a reminder was already sent and the new schedule
      // is already due (a time fix must not resend). Compared against the row
      // read inside this Serializable tx, not the earlier existence read.
      // Other edits (title, location) leave it so they never cause a resend.
      const current = await tx.event.findUnique({
        where: { id },
        select: { date: true, reminderDaysBefore: true, reminderSentAt: true, kind: true, isPublished: true },
      })
      // Publish validated the stored config and pins editVersion without bumping it, so
      // an edit that passed the draft pre-check could otherwise commit after a concurrent
      // publish and strip the payment method. Recheck against the state read here.
      if (current?.isPublished && !exists.isPublished && submittedLacksPayment()) {
        throw new Error(PUBLISHED_PAYMENT_GUARD)
      }
      const rearmReminder = shouldRearmReminder(current, newData)
      const updateResult = await tx.event.updateMany({
        // Clearing the slug only matches while unpublished, so a concurrent publish
        // between the pre-check and this write cannot leave a published event slug-less.
        where: {
          id,
          ...(seenVersion === null ? (legacySeenAt ? { updatedAt: legacySeenAt } : {}) : { editVersion: seenVersion }),
          ...(parsed.slug ? {} : { isPublished: false }),
        },
        data: {
          ...newData,
          ...(rearmReminder ? { reminderSentAt: null } : {}),
          editVersion: { increment: 1 },
          // Empty array (not undefined) so removing every custom question
          // persists — undefined makes Prisma omit the column, leaving the old
          // questions in the DB. All readers guard with
          // Array.isArray(...) so [] reads identically to no questions.
          customQuestions: customQuestions.length > 0 ? customQuestions : [],
          // Empty array (not undefined) so removing every organiser persists —
          // same rationale as customQuestions above. Readers guard with
          // Array.isArray(...), so [] reads identically to "no organisers".
          organizers: organizers.length > 0 ? organizers : [],
        },
      })
      if (updateResult.count === 0) {
        // Disambiguate: slug-clear rejected because the event is now published,
        // versus a plain stale-edit mismatch.
        if (!parsed.slug) {
          const now = await tx.event.findUnique({ where: { id }, select: { isPublished: true } })
          if (now?.isPublished) throw new Error(PUBLISHED_SLUG_GUARD)
        }
        throw new StaleEventError()
      }

      await applyImageOp(tx, id, EventImageKind.BANNER, banner)
      await applyImageOp(tx, id, EventImageKind.POSTER, poster)
      await logAuditGuardedTx(tx, gate.actor, "EVENT_UPDATED", "Event", id, { slug: parsed.slug, removedTicketTypeIds })
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    break
   } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "updateEvent")
    if (e instanceof StaleEventError) {
      return {
        error: "This event was changed by someone else since you opened it. Reload the page and reapply your edit.",
      }
    }
    if (msg === PUBLISHED_PAYMENT_GUARD) {
      return { error: paidEventPaymentError(parsed.onlinePaymentEnabled, stripeOk) }
    }
    if (msg === PUBLISHED_SLUG_GUARD || msg.includes(PUBLISHED_SLUG_CONSTRAINT)) {
      return { error: SLUG_REQUIRED_WHILE_PUBLISHED }
    }
    if (msg.includes("Unique constraint")) return { error: "Slug already in use" }
    // TICKET_TYPE_IN_USE = pre-checked; Foreign key = race backstop (defensive: the schema FK is onDelete: Cascade, not Restrict).
    if (msg === TICKET_TYPE_IN_USE || msg.includes("Foreign key constraint"))
      return { error: "Cannot remove a ticket type that already has registrations" }
    if (msg.startsWith(CAPACITY_BELOW_SOLD)) {
      const [, sold, ...nameParts] = msg.split(":")
      return { error: `Cannot set ${nameParts.join(":")} capacity below ${sold} already sold` }
    }
    // Lost a serialization race to a concurrent registration — retry the whole
    // edit so the sold-quantity aggregate re-runs on fresh data.
    if (isP2034(e)) {
      if (attempt < MAX_TX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, serializationBackoffMs(attempt)))
        continue
      }
      return { error: "Someone is registering for this event right now — reload the page and reapply your edit." }
    }
    throw e
   }
  }

  const sync = await syncEventToWebsite(id)
  revalidatePath(`/events/${id}/edit`)
  revalidatePath("/events")
  // ?saved=1 lets the edit page flash a success banner — the redirect back to
  // this same page otherwise gives the admin no signal the save landed (#save-feedback).
  redirect(`/events/${id}/edit?saved=1${sync.ok ? "" : "&sync=failed"}`)
}

/**
 * Throw a guard marker when the event still has data a delete would cascade away:
 * active registrations, an OPEN card checkout, or fundraiser entries (the
 * Fundraiser -> FundraiserEntry -> FundraiserPayment cascade would destroy the
 * fundraiser ledger, including recorded payments).
 *
 * Why: CheckoutSession.event is onDelete: Cascade, so deleting an event
 * mid-checkout wipes the staging row; the customer then pays, the webhook finds
 * no staging row, and (pre-fix) silently no-ops: a real charge with zero CRM
 * record. It also destroys paid registration records under the no-refund
 * policy. Mirrors resetEventRegistrations' guard: cancel/refund them
 * individually first. An OPEN CheckoutSession is the live-payment window;
 * non-CANCELLED registrations cover PENDING + PAID.
 * @param tx the deleteEvent transaction client
 * @param id Event.id
 * @throws Error("GUARDED_DELETE_BLOCKED"), Error("LATE_CHECKOUT_DELETE_BLOCKED"), Error("PAYMENT_RECORDS_DELETE_BLOCKED") or Error("FUNDRAISER_DELETE_BLOCKED")
 */
async function assertNoActiveRegistrationsOrCheckouts(tx: Prisma.TransactionClient, id: number): Promise<void> {
  const activeRegistrations = await tx.registration.count({
    where: { eventId: id, paymentStatus: { not: "CANCELLED" } },
  })
  const openCheckouts = await tx.checkoutSession.count({
    where: { eventId: id, status: "OPEN" },
  })
  if (activeRegistrations > 0 || openCheckouts > 0) {
    throw new Error("GUARDED_DELETE_BLOCKED")
  }
  // Blocked only by an EXPIRED checkout that can still be claimed late (ticket
  // row holding its payload, or a pay-now row inside the 72h grace): nothing to
  // cancel, the block lifts once the sweep scrubs it / the grace window ends.
  const lateClaimable = await tx.checkoutSession.count({
    where: { eventId: id, OR: [LATE_CLAIMABLE_WHERE, payNowLateClaimableWhere()] },
  })
  if (lateClaimable > 0) throw new Error("LATE_CHECKOUT_DELETE_BLOCKED")
  // Terminal states that still stand for taken money: a charged-but-unbooked
  // checkout (UNFULFILLED), a completed one, or a cancelled registration that
  // still carries its Stripe reference (refund or chargeback). Deleting would
  // remove the only CRM record of the payment.
  const paymentRecords =
    (await tx.checkoutSession.count({
      // Fundraiser-linked rows are excluded: a live entry is reported by the
      // FUNDRAISER_DELETE_BLOCKED check below with an accurate message.
      where: { eventId: id, fundraiserEntryId: null, status: { in: ["COMPLETED", "UNFULFILLED"] } },
    })) +
    (await tx.registration.count({ where: { eventId: id, paymentRef: { not: null } } }))
  if (paymentRecords > 0) throw new Error("PAYMENT_RECORDS_DELETE_BLOCKED")
  const fundraiserEntries = await tx.fundraiserEntry.count({
    where: { fundraiser: { eventId: id } },
  })
  if (fundraiserEntries > 0) throw new Error("FUNDRAISER_DELETE_BLOCKED")
}

/**
 * Map a deleteEvent transaction failure to its caller-facing result. The
 * P2034 serialization race is handled by the retry loop in deleteEvent itself
 * (it needs the attempt counter), so it never reaches here.
 * @param e the error thrown by the delete transaction
 * @returns a friendly ActionResult error
 */
function deleteEventFailureResult(e: unknown): ActionResult {
  const msg = e instanceof Error ? e.message : String(e)
  if (msg === "GUARDED_DELETE_BLOCKED") {
    return {
      error: "This event has registrations or a payment in progress — cancel them individually before deleting.",
    }
  }
  if (msg === "LATE_CHECKOUT_DELETE_BLOCKED") {
    return {
      error: "An abandoned checkout for this event may still be confirmed by Stripe (up to 72 hours). There is nothing to cancel — try again after the abandoned-checkout sweep clears it.",
    }
  }
  if (msg === "PAYMENT_RECORDS_DELETE_BLOCKED") {
    return {
      error: "This event has card payment records, so it cannot be deleted. Keep it, or unpublish it to hide it.",
    }
  }
  if (msg === "FUNDRAISER_DELETE_BLOCKED") {
    return {
      error: "This event has fundraiser entries — remove them from the Fundraiser tab before deleting the event. Entries with card payments cannot be removed in-app.",
    }
  }
  logger.error("[deleteEvent] delete failed", { error: msg })
  return { error: "Could not delete this event. Please try again." }
}

/** Delete an event. ADMIN only. */
export async function deleteEvent(id: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }

  // Existence check — also keeps syncEventDeletion from firing for
  // arbitrary ids that never existed. Select the slug too so the public page
  // cache can be invalidated — syncEventDeletion only tells the
  // external website, it never touches this app's own /e/[slug] render.
  const exists = await prisma.event.findUnique({ where: { id }, select: { id: true, slug: true } })
  if (!exists) return { error: "Event not found" }

  // Safety check + deletion must be one serialized operation: a checkout
  // created between a standalone count and the delete would be wiped by the
  // event cascade while Stripe completes the payment. Wrap both in a
  // Serializable txn and re-check inside it so count + delete see one
  // consistent snapshot; a concurrent checkout/reregistration that races the
  // delete produces P2034, which we catch and retry on.
  const MAX_TX_ATTEMPTS = 3
  for (let attempt = 1; ; attempt++) {
   try {
    await prisma.$transaction(async (tx) => {
      await assertNoActiveRegistrationsOrCheckouts(tx, id)
      // registrations/ticket types cascade (schema); a future FK or transient
      // error must surface as a friendly message, not a 500.
      // redirect() below must stay OUTSIDE this txn (it throws NEXT_REDIRECT).
      // CheckoutSession.event is onDelete: Restrict. Only EXPIRED rows (abandoned
      // checkouts, no money taken) may go; the guard above rejected the rest.
      await tx.checkoutSession.deleteMany({ where: { eventId: id, status: "EXPIRED" } })
      await tx.event.delete({ where: { id } })
      await logAuditGuardedTx(tx, gate.actor, "EVENT_DELETED", "Event", id, {})
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    break
   } catch (e: unknown) {
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "deleteEvent")
    // Serialization race — retry so count + delete re-run on fresh data.
    if (isP2034(e)) {
      if (attempt < MAX_TX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, serializationBackoffMs(attempt)))
        continue
      }
      return { error: "Someone is registering for this event right now — reload the page and try again." }
    }
    return deleteEventFailureResult(e)
   }
  }
  // A failed delete push leaves the event live on the website; Resync replays it
  // from the EVENT_DELETED audit row, so flag it on the list page.
  const sync = await syncEventDeletion(id)
  revalidatePath("/events")
  if (exists.slug) revalidatePath(`/e/${exists.slug}`)
  redirect(sync.ok ? "/events" : "/events?sync=failed")
}

/** Publish or unpublish an event. Editors only. */
export async function publishEvent(id: number, publish: boolean): Promise<ActionResultWithSuccess> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }
  if (typeof publish !== "boolean") return { error: "Invalid request" } // AUD-4-13

  // Select the slug so the public event page can be revalidated too — publish
  // flips the page between full render and notFound(), so a stale cached
  // render of the previous state must not survive the toggle.
  const exists = await prisma.event.findUnique({
    where: { id },
    select: {
      id: true, slug: true, isPublished: true, editVersion: true,
      bankBsb: true, bankAccount: true, onlinePaymentEnabled: true,
      tieredPricingEnabled: true, familyPricingTiers: true,
      ticketTypes: { select: { price: true } },
    },
  })
  if (!exists) return { error: "Event not found" }

  // Publishing exposes /e/<slug>; a staff-only event (no slug) has no such page.
  if (publish && !exists.slug) return { error: "Set a slug before publishing" }
  // A paid event with no card payment and no bank details would tell
  // registrants to pay by transfer with no account shown.
  const stripeOk = stripeConfigured()
  if (publish && paidEventLacksPaymentMethod({
    ticketPrices: exists.ticketTypes.map((t) => t.price),
    tierPrices: Array.isArray(exists.familyPricingTiers)
      ? exists.familyPricingTiers.filter((t): t is number => typeof t === "number")
      : [],
    tieredPricingEnabled: exists.tieredPricingEnabled,
    onlinePaymentEnabled: exists.onlinePaymentEnabled,
    stripeConfigured: stripeOk,
    bankBsb: exists.bankBsb,
    bankAccount: exists.bankAccount,
  })) return { error: paidEventPaymentError(exists.onlinePaymentEnabled, stripeOk) }

  // Conditions live in the where clause so a concurrent slug-clear can't slip
  // between the read above and the write (DB CHECK is the final backstop), and
  // `isPublished: !publish` makes the write itself prove a real state change:
  // only the request that actually flipped the flag audits it, so a stale
  // pre-write read can't skip or double an audit row (the audit row is written in the same transaction as the flip).
  // Publishing also pins editVersion to the row we validated: any concurrent save
  // (e.g. clearing bank details) increments it, so the write matches 0 rows instead
  // of publishing a paid event that no longer has a payment method.
  let count: number
  try {
    // The audit row commits with the flip, so only the request that flipped the flag audits it.
    count = await prisma.$transaction(async (tx) => {
      const res = await tx.event.updateMany({
        where: publish ? { id, isPublished: false, slug: { not: null }, editVersion: exists.editVersion } : { id, isPublished: true },
        data: { isPublished: publish },
      })
      if (res.count > 0) {
        await logAuditGuardedTx(tx, gate.actor, publish ? "EVENT_PUBLISHED" : "EVENT_UNPUBLISHED", "Event", id, { published: publish })
      }
      return res.count
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "publishEvent", "Event changed concurrently, please try again")
    if (audited) return audited
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes(PUBLISHED_SLUG_CONSTRAINT)) return { error: "Set a slug before publishing" }
    throw e
  }
  if (count === 0) {
    // Nothing flipped: already in the requested state (no-op, not auditable), or the event vanished / lost its slug.
    const now = await prisma.event.findUnique({ where: { id }, select: { isPublished: true, slug: true } })
    if (!now) return { error: "Event not found" }
    // Derive the error from the real cause, not from the state a racing toggle may have just changed.
    if (publish && !now.slug) return { error: "Set a slug before publishing" }
    if (now.isPublished !== publish) return { error: "Event changed concurrently, please try again" }
  }
  const sync = await syncEventToWebsite(id)
  revalidatePath(`/events/${id}/edit`)
  if (exists.slug) revalidatePath(`/e/${exists.slug}`)
  revalidatePath("/events")
  // An unpublish that failed to reach the website leaves the event live there.
  if (!sync.ok) return { success: "Saved", warning: WEBSITE_SYNC_WARNING }
}

/**
 * Manually open/close public registration without unpublishing the event — the event page stays
 * live and shows a "registration closed" panel. canEdit-gated.
 */
export async function setRegistrationClosed(id: number, closed: boolean): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(id)) return { error: "Invalid event" }
  if (typeof closed !== "boolean") return { error: "Invalid request" } // AUD-4-13

  // Select the slug so the public event page can be revalidated too — closing
  // registration must invalidate the cached /e/<slug> render immediately.
  const exists = await prisma.event.findUnique({ where: { id }, select: { id: true, slug: true } })
  if (!exists) return { error: "Event not found" }

  const failed = await runAuditedWrite("setRegistrationClosed", () => prisma.$transaction(async (tx) => {
    await tx.event.update({ where: { id }, data: { registrationClosed: closed } })
    await logAuditGuardedTx(tx, gate.actor, "EVENT_REGISTRATION_CLOSED", "Event", id, { closed })
  }))
  if (failed) return failed
  revalidatePath(`/events/${id}/edit`)
  if (exists.slug) revalidatePath(`/e/${exists.slug}`)
  revalidatePath("/events")
}

/**
 * Backstop for missed webhooks: re-push every event to the website. ADMIN only.
 */
export async function resyncEventsToWebsite(): Promise<ActionResultWithSuccess> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off

  const { synced, failed, truncated, disabled } = await resyncAllEvents()
  if (disabled) return { error: "Website sync is not configured — nothing was sent." }
  // Audit-only event (no paired DB mutation: the push goes to the external website), so logAudit stays.
  // ADMIN-only bulk push of up to 500 events' public data — leave a trail of who
  // triggered a full resync and when, like every sibling event action.
  await logAudit(gate.actor, "EVENTS_RESYNCED", "Event", undefined, { synced, failed, truncated })
  return { success: `Synced ${synced} event${synced === 1 ? "" : "s"} to website${failed ? `, ${failed} failed` : ""}${truncated ? " (capped at 500 — some events or deletions not synced)" : ""}` }
}

// Event access-delegation actions (volunteer view token, organiser assignment)
// live in ./eventAccess.
