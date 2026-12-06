"use server"

import { LATE_CLAIMABLE_WHERE, payNowLateClaimableWhere } from "@/lib/checkoutSweep"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { z } from "zod"
import { auth } from "@/auth"
import { requireRole } from "@/lib/requireRole"
import { paymentMethodOf } from "@/lib/paymentMethod"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { canEdit, isAdmin, canViewPeople, canEditOrOrganise } from "@/lib/roleGuard"
import { canManageEvent } from "@/lib/eventManager"
import { isValidPgId, isValidEmail, isP2034 } from "@/lib/validation"
import { Prisma } from "@/lib/generated/prisma/client"
import { logAudit } from "@/lib/audit"
import { logAuditGuardedTx, AuditWriteError, auditWriteFailedResult, runAuditedWrite, runAuditedValue } from "@/lib/auditGuard"
import { actorId } from "@/lib/actor"
import { safeDecrypt, encrypt } from "@/lib/crypto"
import { toAnswerMap } from "@/lib/eventAnswers"
import { formatAnswerForCsv, isAttendeeScoped, isQuestionApplicable, type CustomQuestion } from "@/lib/eventQuestions"
import { sendPaymentReminderEmail } from "@/lib/email"
import { getChurchName } from "@/lib/emailTemplateStore"
import { fmtAUD } from "@/lib/formatting"
import { owesPayment } from "@/lib/registrationPayment"
import { toFloat } from "@/lib/utils"
import { logger } from "@/lib/logger"

import type { ActionResult } from "./types"
import { assertFeature, featureGuard } from "@/lib/featureFlags"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"

/**
 * Guarded registration status flip: updateMany with the source state in the
 * predicate, plus the audit row in the same transaction (only when a row changed).
 * @param name the audited-run label
 * @param actor the acting user id
 * @param registrationId the registration to flip
 * @param eventId the owning event
 * @param fromStatus the Prisma `paymentStatus` predicate for the source state
 * @param toStatus the new status
 * @param auditAction the audit action to record
 * @returns the audited run result carrying the updateMany count
 */
function flipRegistrationStatus(
  name: string,
  actor: number,
  registrationId: number,
  eventId: number,
  fromStatus: Prisma.RegistrationWhereInput["paymentStatus"],
  toStatus: "PAID" | "CANCELLED",
  auditAction: "REGISTRATION_PAID" | "REGISTRATION_CANCELLED",
) {
  return runAuditedValue(name, () => prisma.$transaction(async (tx) => {
    const r = await tx.registration.updateMany({
      where: { id: registrationId, eventId, paymentStatus: fromStatus },
      data: { paymentStatus: toStatus },
    })
    if (r.count > 0) await logAuditGuardedTx(tx, actor, auditAction, "Registration", registrationId, { eventId })
    return r
  }))
}

/** Mark a registration paid. Editors only. */
export async function markPaid(registrationId: number, eventId: number): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off

  // AUD-4-13: server-action args are typed, not checked at runtime.
  if (!isValidPgId(registrationId) || !isValidPgId(eventId)) return { error: "Registration not found" }
  const reg = await prisma.registration.findUnique({ where: { id: registrationId }, select: { eventId: true, paymentStatus: true, totalAmount: true } })
  if (reg?.eventId !== eventId) return { error: "Registration not found" }

  // State machine: already PAID → idempotent no-op (no re-write, no duplicate
  // audit); CANCELLED → block (a cancelled reg must be re-activated deliberately,
  // never silently flipped back to PAID).
  if (reg.paymentStatus === "PAID") return
  if (reg.paymentStatus === "CANCELLED") return { error: "Cannot mark a cancelled registration as paid" }
  // AUD-4-02: a free ($0) PENDING registration owes nothing, so it can never be "paid".
  if (!owesPayment(reg)) return { error: "Nothing owing" }

  // Guarded transition — only flip a still-PENDING row (updateMany with the
  // source state in the predicate). The read above can go stale: a concurrent
  // cancelRegistration between it and this write would otherwise be silently
  // overwritten back to PAID. count === 0 means we lost that race — the
  // row is no longer PENDING, so re-derive the terminal outcome.
  // REGISTRATION_PAID audit row is written in the same transaction as the flip.
  const run = await flipRegistrationStatus("markPaid", gate.actor, registrationId, eventId, "PENDING", "PAID", "REGISTRATION_PAID")
  if ("error" in run) return run
  const res = run.value
  if (res.count === 0) {
    const cur = await prisma.registration.findUnique({ where: { id: registrationId }, select: { paymentStatus: true } })
    if (cur?.paymentStatus === "PAID") return
    return { error: "Cannot mark a cancelled registration as paid" }
  }
  revalidatePath(`/events/${eventId}/registrations`)
}

/** Cancel a registration. Editors only. */
export async function cancelRegistration(registrationId: number, eventId: number): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off

  // AUD-4-13: server-action args are typed, not checked at runtime.
  if (!isValidPgId(registrationId) || !isValidPgId(eventId)) return { error: "Registration not found" }
  const reg = await prisma.registration.findUnique({ where: { id: registrationId }, select: { eventId: true, paymentStatus: true } })
  if (reg?.eventId !== eventId) return { error: "Registration not found" }

  // Already CANCELLED → idempotent no-op. PENDING or PAID → cancel (cancelling a
  // PAID registration is a legitimate refund path).
  if (reg.paymentStatus === "CANCELLED") return

  // Guarded updateMany: the row may be deleted (resetEventRegistrations) or
  // cancelled concurrently after the read above; update() would throw P2025.
  // REGISTRATION_CANCELLED audit row is written in the same transaction as the flip.
  const run = await flipRegistrationStatus("cancelRegistration", gate.actor, registrationId, eventId, { not: "CANCELLED" }, "CANCELLED", "REGISTRATION_CANCELLED")
  if ("error" in run) return run
  const res = run.value
  if (res.count === 0) {
    const cur = await prisma.registration.findUnique({ where: { id: registrationId }, select: { paymentStatus: true } })
    if (cur?.paymentStatus === "CANCELLED") return
    return { error: "Registration not found" }
  }
  revalidatePath(`/events/${eventId}/registrations`)
}

const REACTIVATE_FULL = "REACTIVATE_FULL"
const REACTIVATE_OFFERED = "REACTIVATE_OFFERED"
const REACTIVATE_DUPLICATE = "REACTIVATE_DUPLICATE"

/**
 * Reactivate a CANCELLED registration (AUD-4-12). Editors only; the page also
 * gates the button on `canEdit`. Re-checks capacity for every capacity-limited
 * ticket type on the registration (cancelled rows free their seats, so another
 * sign-up may have taken them) and rejects when it no longer fits. Seats already
 * offered to the waitlist (notified, not yet taken) count as held, so a reactivation
 * cannot take a seat that was promised to someone else. Also rejects when the same
 * email already has an active registration for the event.
 *
 * Status after reactivation is always PENDING (staff re-confirm with Mark Paid:
 * a leftover `paymentRef` may belong to a refunded or charged-back payment).
 * No email is sent and nothing is refunded or charged.
 * @param registrationId - Registration.id
 * @param eventId - Event.id the registration must belong to (IDOR guard)
 * @returns `{ error }` on denial, not found, duplicate active registration, event full, or seat offered to the waitlist; otherwise undefined.
 */
export async function reactivateRegistration(registrationId: number, eventId: number): Promise<ActionResult> {
  return guardedAction(
    { guard: canEdit, feature: "events", args: z.tuple([pgIdArg, pgIdArg]) },
    [registrationId, eventId],
    async ({ session }, [registrationId, eventId]) => {
      const reg = await prisma.registration.findUnique({
        where: { id: registrationId },
        select: { eventId: true, paymentStatus: true, paymentRef: true, anonymizedAt: true },
      })
      if (reg?.eventId !== eventId) return { error: "Registration not found" }
      // Already active: idempotent no-op (no re-write, no duplicate audit).
      if (reg.paymentStatus !== "CANCELLED") return
      // A purged registration has no contact details left; it cannot be revived.
      if (reg.anonymizedAt) return { error: "This registration's details were purged and it cannot be reactivated" }

      // Always PENDING: the prior payment state is not recorded, and a leftover paymentRef
      // can belong to a refunded or charged-back payment (Stripe cancels keep it). Staff
      // re-confirm with Mark Paid.
      const nextStatus = "PENDING"
      try {
        const run = await runAuditedValue("reactivateRegistration", () => prisma.$transaction(async (tx) => {
          // Re-read inside the tx: a concurrent reactivate already counts this row's seats,
          // so the capacity check below would double-count and wrongly report "full".
          // count 0 falls through to the caller's already-active no-op handling.
          const fresh = await tx.registration.findUnique({ where: { id: registrationId }, select: { paymentStatus: true, anonymizedAt: true, emailHash: true } })
          // anonymizedAt: a purge that committed since the outer read must surface the purge error, not "full".
          if (fresh?.paymentStatus !== "CANCELLED" || fresh.anonymizedAt) return { count: 0 }
          // Same person re-registered after cancelling: reviving this row would double-book them.
          if (fresh.emailHash) {
            const dup = await tx.registration.findFirst({
              where: { eventId, emailHash: fresh.emailHash, paymentStatus: { not: "CANCELLED" }, id: { not: registrationId } },
              select: { id: true },
            })
            if (dup) throw new Error(REACTIVATE_DUPLICATE)
          }
          const items = await tx.registrationItem.findMany({
            where: { registrationId },
            select: { quantity: true, ticketTypeId: true, ticketType: { select: { name: true, capacity: true } } },
          })
          for (const item of items) {
            const cap = item.ticketType.capacity
            if (cap == null) continue
            // This registration is CANCELLED, so the aggregate excludes its own seats.
            const agg = await tx.registrationItem.aggregate({
              where: { ticketTypeId: item.ticketTypeId, registration: { paymentStatus: { not: "CANCELLED" } } },
              _sum: { quantity: true },
            })
            const taken = (agg._sum.quantity ?? 0) + item.quantity
            if (taken > cap) throw new Error(`${REACTIVATE_FULL}:${item.ticketType.name}`)
            // Waitlist entries already offered a seat (notified, details not purged) hold it until they
            // register; entries whose email now holds an active registration are already in `taken`.
            const notified = await tx.waitlist.findMany({
              where: { eventId, ticketTypeId: item.ticketTypeId, notifiedAt: { not: null }, anonymizedAt: null },
              select: { emailHash: true },
            })
            const hashes = notified.map((w) => w.emailHash).filter((h): h is string => h != null)
            const registered = hashes.length
              ? await tx.registration.findMany({
                  where: { eventId, emailHash: { in: hashes }, paymentStatus: { not: "CANCELLED" }, items: { some: { ticketTypeId: item.ticketTypeId } } },
                  select: { emailHash: true },
                })
              : []
            const done = new Set(registered.map((r) => r.emailHash))
            // The reactivated person's own offer is not a competing hold (cancelling kept their waitlist row).
            const offered = notified.filter((w) => !w.emailHash || (w.emailHash !== fresh.emailHash && !done.has(w.emailHash))).length
            if (taken + offered > cap) throw new Error(`${REACTIVATE_OFFERED}:${item.ticketType.name}`)
          }
          const r = await tx.registration.updateMany({
            // anonymizedAt: null — a purge committing after the outer read must not be revived.
            where: { id: registrationId, eventId, paymentStatus: "CANCELLED", anonymizedAt: null },
            data: { paymentStatus: nextStatus },
          })
          if (r.count > 0) await logAuditGuardedTx(tx, actorId(session), "REGISTRATION_REACTIVATED", "Registration", registrationId, { eventId, paymentStatus: nextStatus })
          return r
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }))
        if ("error" in run) return run
        if (run.value.count === 0) {
          // Lost a race: reactivated (or deleted) concurrently.
          const cur = await prisma.registration.findUnique({ where: { id: registrationId }, select: { paymentStatus: true, anonymizedAt: true } })
          if (cur?.anonymizedAt) return { error: "This registration's details were purged and it cannot be reactivated" }
          if (cur && cur.paymentStatus !== "CANCELLED") return
          return { error: cur ? "Registration changed, please reload and try again" : "Registration not found" }
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (msg.startsWith(`${REACTIVATE_FULL}:`)) {
          return { error: `Cannot reactivate: ${msg.slice(REACTIVATE_FULL.length + 1)} is full` }
        }
        if (msg.startsWith(`${REACTIVATE_OFFERED}:`)) {
          return { error: `Cannot reactivate: the remaining ${msg.slice(REACTIVATE_OFFERED.length + 1)} seats are offered to the waitlist` }
        }
        if (msg === REACTIVATE_DUPLICATE) {
          return { error: "Cannot reactivate: this person already has an active registration for the event" }
        }
        throw e
      }
      revalidatePath(`/events/${eventId}/registrations`)
    },
  )
}

/** Check an attendee in or out. Editors or the event's assigned organiser only. */
export async function toggleAttendeeCheckIn(
  attendeeId: number,
  eventId: number,
  checkIn: boolean,
): Promise<ActionResult> {
  const session = await auth()
  // Editors keep full access; an EVENT_ORGANISER assigned to this specific
  // event may also check attendees in on the day — the whole
  // organiser-delegation feature exists to let a non-admin volunteer run
  // their event, and check-in is the one action day-of that only admins
  // could previously perform.
  if (!session?.user || !canEditOrOrganise(session.user.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  // AUD-4-13: validate BEFORE canManageEvent, which queries the DB with eventId
  // for organisers (an out-of-int4 id would throw there).
  if (!isValidPgId(attendeeId) || !isValidPgId(eventId)) return { error: "Attendee not found" }
  if (typeof checkIn !== "boolean") return { error: "Invalid request" }
  if (!(await canManageEvent(actorId(session), eventId, session.user.role))) {
    return { error: "Unauthorized" }
  }

  // IDOR: the attendee must belong to a registration of this event.
  const attendee = await prisma.attendee.findUnique({
    where: { id: attendeeId },
    select: { registrationItem: { select: { registration: { select: { eventId: true } } } } },
  })
  if (attendee?.registrationItem.registration.eventId !== eventId) {
    return { error: "Attendee not found" }
  }

  const failed = await runAuditedWrite("toggleAttendeeCheckIn", () => prisma.$transaction(async (tx) => {
    await tx.attendee.update({
      where: { id: attendeeId },
      data: { checkedInAt: checkIn ? new Date() : null },
    })
    await logAuditGuardedTx(tx, actorId(session), checkIn ? "ATTENDEE_CHECKED_IN" : "ATTENDEE_CHECKED_OUT", "Attendee", attendeeId, { eventId })
  }))
  if (failed) return failed
  revalidatePath(`/events/${eventId}/check-in`)
  revalidatePath(`/my-events/${eventId}/check-in`)
}

// Caller-facing message per guard sentinel thrown by assertResetAllowed.
const RESET_BLOCK_MESSAGES: Record<string, string> = {
  RESET_PUBLISHED: "This event is published — reset is disabled.",
  RESET_REGISTRATIONS: "This event has registrations — cancel them individually before resetting.",
  RESET_PAYMENT_IN_PROGRESS: "A payment is in progress — wait for it to finish before resetting.",
  RESET_PAYMENT_RECORDS: "This event has card payment records, so its registrations cannot be reset.",
}

/**
 * Reset guards, run inside resetEventRegistrations' Serializable transaction.
 * Refuses on registration HISTORY (not publish state: isPublished is a
 * reversible toggle, so a published event with PAID registrations could be
 * unpublished then reset, losing paid records under the no-refund policy), on
 * a card checkout still in flight (OPEN, a late-claimable ticket row, or a
 * pay-now EXPIRED row inside its 72h grace; the delete would strand the paid
 * webhook with no staging row), and on records of money taken. Fundraiser
 * checkouts are excluded: the reset keeps their staging rows.
 * @param tx the reset transaction client
 * @param eventId Event.id
 * @throws Error with a RESET_BLOCK_MESSAGES key when a guard trips (incl. RESET_PUBLISHED)
 */
async function assertResetAllowed(tx: Prisma.TransactionClient, eventId: number): Promise<void> {
  // Re-read publish state inside the tx: a publish between the pre-check and
  // here must not let the reset through.
  const event = await tx.event.findUnique({ where: { id: eventId }, select: { isPublished: true } })
  if (!event || event.isPublished) throw new Error("RESET_PUBLISHED")
  const activeRegistrations = await tx.registration.count({
    where: { eventId, paymentStatus: { not: "CANCELLED" } },
  })
  if (activeRegistrations > 0) throw new Error("RESET_REGISTRATIONS")
  const openCheckouts = await tx.checkoutSession.count({
    where: {
      eventId,
      fundraiserEntryId: null,
      OR: [{ status: "OPEN" }, LATE_CLAIMABLE_WHERE, payNowLateClaimableWhere()],
    },
  })
  if (openCheckouts > 0) throw new Error("RESET_PAYMENT_IN_PROGRESS")
  const paymentRecords =
    (await tx.checkoutSession.count({
      where: { eventId, fundraiserEntryId: null, status: { in: ["COMPLETED", "UNFULFILLED"] } },
    })) + (await tx.registration.count({ where: { eventId, paymentRef: { not: null } } }))
  if (paymentRecords > 0) throw new Error("RESET_PAYMENT_RECORDS")
}

/**
 * Hard-delete all registrations for a DRAFT event, giving admins a clean slate after they test the
 * public links + payment flow before sharing. Two guards (ADMIN-only + unpublished-only) make it
 * impossible to wipe real public registrations — post-publish, cancelRegistration is the only
 * removal path.
 */
export async function resetEventRegistrations(eventId: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(eventId)) return { error: "Invalid event" }

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, isPublished: true },
  })
  if (!event) return { error: "Event not found" }
  // Re-check server-side — never trust the client-hidden button; the event
  // could have been published between page render and click.
  if (event.isPublished) return { error: "This event is published — reset is disabled." }

  // Every guard count and the delete run in ONE Serializable transaction so a
  // checkout created between a standalone count and the delete cannot be wiped
  // (count-then-delete was not atomic). A concurrent writer produces P2034,
  // retried below on fresh data. Mirrors deleteEvent.
  const MAX_TX_ATTEMPTS = 3
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$transaction(
        async (tx) => {
          await assertResetAllowed(tx, eventId)
          // Fundraiser staging rows (fundraiserEntryId set) are not registrations: keep them.
          // RegistrationItem + Attendee cascade via schema onDelete: Cascade.
          const regs = await tx.registration.deleteMany({ where: { eventId } })
          const waitlist = await tx.waitlist.deleteMany({ where: { eventId } })
          const checkouts = await tx.checkoutSession.deleteMany({
            where: { eventId, fundraiserEntryId: null, status: "EXPIRED" },
          })
          const result = { regs: regs.count, waitlist: waitlist.count, checkouts: checkouts.count }
          await logAuditGuardedTx(tx, gate.actor, "EVENT_REGISTRATIONS_RESET", "Event", eventId, {
            deletedRegistrations: result.regs,
            deletedWaitlist: result.waitlist,
            deletedCheckouts: result.checkouts,
          })
          return result
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      )
      break
    } catch (e: unknown) {
      if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "resetEventRegistrations")
      if (isP2034(e)) {
        if (attempt < MAX_TX_ATTEMPTS) continue
        return { error: "Someone is registering for this event right now — reload the page and try again." }
      }
      const msg = e instanceof Error ? e.message : String(e)
      if (Object.hasOwn(RESET_BLOCK_MESSAGES, msg)) return { error: RESET_BLOCK_MESSAGES[msg] }
      logger.error("[resetEventRegistrations] reset failed", { error: msg })
      return { error: "Could not reset this event. Please try again." }
    }
  }

  revalidatePath(`/events/${eventId}/registrations`)
}

type LabelledAnswer = { label: string; value: string }
type RegistrationAttendeeDTO = {
  name: string
  ticketType: string
  checkedIn: boolean
  answers: LabelledAnswer[]
}
export type RegistrationDetailDTO = {
  id: number
  firstName: string
  lastName: string
  email: string
  phone: string | null
  totalAmount: number
  paymentStatus: string
  paymentMethod: string
  orderAnswers: LabelledAnswer[]
  attendees: RegistrationAttendeeDTO[]
}
export type RegistrationDetailResult = { data: RegistrationDetailDTO } | { error: string }

// Event.customQuestions is Prisma Json — validate the shape at the boundary
// and keep only the fields answer-labelling needs: id/label/type/scope/ticketTypeNames.
function coerceStoredQuestions(raw: unknown): CustomQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: CustomQuestion[] = []
  for (const q of raw) {
    if (!q || typeof q !== "object") continue
    const o = q as Record<string, unknown>
    if (typeof o.id !== "string" || typeof o.label !== "string") continue
    out.push({
      id: o.id,
      label: o.label,
      required: o.required === true,
      type: (typeof o.type === "string" ? o.type : "text") as CustomQuestion["type"],
      scope: o.scope === "attendee" ? "attendee" : "order",
      ticketTypeNames: Array.isArray(o.ticketTypeNames) ? o.ticketTypeNames.filter((n): n is string => typeof n === "string") : undefined,
    })
  }
  return out
}

/**
 * Read-only drill-down into one registration for the admin detail dialog. Decrypts registrant PII +
 * custom answers server-side and returns a plain DTO — never ciphertext. Authz matches BOTH entry
 * points of RegistrationsTable: staff via canViewPeople and an assigned organiser via
 * canManageEvent.
 */
export async function getRegistrationDetail(registrationId: number): Promise<RegistrationDetailResult> {
  const session = await auth()
  const notFound = { error: "Registration not found" }
  if (!session?.user) return notFound
  const role = session.user.role
  if (!canViewPeople(role) && !canEditOrOrganise(role)) return notFound
  const off = await featureGuard("events")
  if (off) return off
  if (!isValidPgId(registrationId)) return notFound

  // Probe the parent event id first — authorize before fetching/decrypting PII.
  const probe = await prisma.registration.findUnique({
    where: { id: registrationId },
    select: { eventId: true },
  })
  if (!probe) return notFound

  const userId = Number.parseInt(session.user.id, 10)
  const allowed =
    canViewPeople(session.user.role) ||
    (await canManageEvent(userId, probe.eventId, session.user.role))
  if (!allowed) return notFound   // generic — never leak existence to a denied caller

  const reg = await prisma.registration.findFirst({
    where: { id: registrationId },
    include: {
      items: { include: { attendees: true, ticketType: { select: { name: true } } } },
      event: { select: { customQuestions: true } },
    },
  })
  if (!reg) return notFound

  const questions = coerceStoredQuestions(reg.event.customQuestions)
  const selectedNames = new Set(reg.items.map(i => i.ticketType.name))

  const orderMap = toAnswerMap(reg.customAnswers)
  const orderAnswers: LabelledAnswer[] = questions
    .filter(q => !isAttendeeScoped(q) && isQuestionApplicable(q, selectedNames))
    .map(q => ({ label: q.label, value: formatAnswerForCsv(orderMap?.[q.id], q.type) }))
    .filter(a => a.value !== "")

  const attendees: RegistrationAttendeeDTO[] = reg.items.flatMap(item =>
    item.attendees.map(a => {
      const map = toAnswerMap(a.answers)
      const answers = questions
        .filter(q => isAttendeeScoped(q) && isQuestionApplicable(q, new Set([item.ticketType.name])))
        .map(q => ({ label: q.label, value: formatAnswerForCsv(map?.[q.id], q.type) }))
        .filter(v => v.value !== "")
      return { name: a.name, ticketType: item.ticketType.name, checkedIn: a.checkedInAt != null, answers }
    }),
  )

  // Audit-only read event (no paired mutation), so logAudit stays.
  await logAudit(actorId(session), "VIEW_REGISTRATION", "Registration", registrationId, { eventId: probe.eventId })

  return {
    data: {
      id: reg.id,
      firstName: reg.firstName,
      lastName: reg.lastName,
      email: reg.email ? safeDecrypt(reg.email) : "",
      phone: reg.phone ? safeDecrypt(reg.phone) : null,
      totalAmount: Number(reg.totalAmount),
      paymentStatus: reg.paymentStatus,
      paymentMethod: paymentMethodOf(reg.paymentRef),
      orderAnswers,
      attendees,
    },
  }
}

const MAX_REMINDER_BATCH_SIZE = 200

export type ReminderRow = { registrationId: number }
export type SendRemindersResult =
  | { error: string }
  | { sent: number; failed: number; skipped: number; errors: { registrationId: number; error: string }[] }

/** Window in which a registration that already got a SUCCESS reminder is not reminded again (AUD-4-11). */
const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000

/**
 * Delivered-but-unrecorded reminders: registrationId to send time (ms). Filled when the email went out but the
 * SUCCESS row could not be written, so the 24h cooldown still holds for this process (single-instance app).
 * Best effort only: it does not survive a restart.
 */
const unrecordedReminderSends = new Map<number, number>()

/**
 * Registration ids whose reminder was delivered inside the cooldown but never recorded in the DB.
 * Prunes expired entries as a side effect.
 * @param ids candidate registration ids
 * @returns the ids still inside the cooldown
 */
function unrecordedRecentlySent(ids: number[]): number[] {
  const cutoff = Date.now() - REMINDER_COOLDOWN_MS
  for (const [id, at] of unrecordedReminderSends) if (at < cutoff) unrecordedReminderSends.delete(id)
  return ids.filter((id) => unrecordedReminderSends.has(id))
}
const RECENTLY_REMINDED = "Reminded in the last 24 hours"

// Only the body is operator-authored. The subject is fixed server-side
// (`Payment pending — <event title>`) — a free-text subject would let PII/amounts
// reach mail-server logs, which store subjects in plaintext.
const reminderTextSchema = z.object({
  message: z.string().trim().min(1, "Message is required").max(5000),
})

type ReminderCandidate = {
  id: number
  firstName: string
  email: string | null
  paymentStatus: string
  totalAmount: import("@/lib/generated/prisma/client").Prisma.Decimal | string | number
  publicToken: string
}

/**
 * Persists one PaymentReminderSend tracking row. A failure here must not abort
 * the batch or be mistaken for a delivery failure — log and carry on (mirrors
 * receipt.ts). Split out of sendPaymentReminders since it's called from both
 * the success and failure paths below.
 * @param registrationId registration reminded
 * @param email recipient email (plaintext; encrypted here)
 * @param sentById acting user id
 * @param status send outcome (SendOutcome.SUCCESS or SendOutcome.FAILED)
 * @param errorMessage fixed failure text, never raw SMTP output
 * @returns whether the row was written
 */
async function persistReminderSendRow(
  registrationId: number,
  email: string,
  sentById: number,
  status: typeof SendOutcome.SUCCESS | typeof SendOutcome.FAILED,
  errorMessage?: string,
): Promise<boolean> {
  try {
    await prisma.paymentReminderSend.create({
      data: { registrationId, sentTo: encrypt(email), sentById, status, errorMessage },
    })
    return true
  } catch (writeErr) {
    logger.error(`[reminder] failed to persist ${status} paymentReminderSend`, {
      error: writeErr instanceof Error ? writeErr.message : String(writeErr),
    })
    return false
  }
}

/**
 * Re-validates and sends one payment reminder, tracking the outcome. Split out of sendPaymentReminders' loop to keep
 * that function's cognitive complexity down: each early return here mirrors a `continue` there.
 * `skipped: true` marks a not-sent-on-purpose row (reminded within 24h), counted apart from failures.
 * @param registrationId the registration to remind
 * @param reg its loaded candidate row, or undefined when missing
 * @param ctx shared event/message context and the recently-reminded set
 */
async function sendOneReminder(
  registrationId: number,
  reg: ReminderCandidate | undefined,
  ctx: { eventTitle: string; eventSlug: string; base: string; message: string; churchName: string; sentById: number; recentlyReminded: Set<number> },
): Promise<{ ok: true } | { ok: false; error: string; skipped?: true }> {
  if (!reg) return { ok: false, error: "Registration not found" }
  if (reg.paymentStatus !== "PENDING") return { ok: false, error: "No longer pending" }
  if (!owesPayment(reg)) return { ok: false, error: "Nothing owing" }
  const email = reg.email ? safeDecrypt(reg.email) : ""
  if (!isValidEmail(email)) return { ok: false, error: "No valid email" }
  // A repeat click or overlapping batch must not flood the recipient: skip (not a failure) when a SUCCESS went out in the last 24h.
  if (ctx.recentlyReminded.has(registrationId)) return { ok: false, error: RECENTLY_REMINDED, skipped: true }

  const eventUrl = new URL(`/e/${ctx.eventSlug}/success?ref=${reg.publicToken}`, ctx.base).toString()
  try {
    await sendPaymentReminderEmail(email, {
      churchName: ctx.churchName,
      eventTitle: ctx.eventTitle,
      recipientName: reg.firstName,
      amountDue: fmtAUD(toFloat(reg.totalAmount)),
      message: ctx.message,
      eventUrl,
    })
  } catch {
    // Delivery failed — the email did NOT go out. Never log the raw error:
    // nodemailer/SMTP messages embed the recipient address. Log
    // a stable message + the non-PII registrationId only.
    logger.error("[reminder] sendPaymentReminders failed", { registrationId })
    await persistReminderSendRow(registrationId, email, ctx.sentById, SendOutcome.FAILED, "Email delivery failed")
    return { ok: false, error: "Email delivery failed" }
  }
  // Delivered. Persist the SUCCESS row separately — a tracking-write failure
  // here must NOT be caught as a delivery failure (the email already went out)
  // nor abort the batch. Count it as sent regardless, so any retry is driven by
  // real delivery state, never a lost DB write.
  // If the row is lost, remember the send in memory so the 24h cooldown still blocks a duplicate email.
  const recorded = await persistReminderSendRow(registrationId, email, ctx.sentById, SendOutcome.SUCCESS)
  if (!recorded) unrecordedReminderSends.set(registrationId, Date.now())
  return { ok: true }
}

/**
 * Bulk payment-reminder send for an event organiser/admin. Every attempt is re-validated
 * server-side (status/email/amount) — the client's selection is only ever a list of ids, never
 * trusted for content. Each send writes its own tracking row immediately (not a trailing
 * createMany) so an interrupted batch never loses a record of what was actually sent.
 */
export async function sendPaymentReminders(
  eventId: number,
  rows: ReminderRow[],
  message: string
): Promise<SendRemindersResult> {
  const session = await auth()
  const userId = Number.parseInt(session?.user?.id ?? "", 10)
  if (Number.isNaN(userId) || !canEditOrOrganise(session?.user?.role)) return { error: "Unauthorized" }
  const off = await featureGuard("events")
  if (off) return off
  // AUD-4-13: shape-check the untyped client payload before it reaches the DB.
  if (
    !isValidPgId(eventId) ||
    typeof message !== "string" ||
    !Array.isArray(rows) ||
    !rows.every((r) => r !== null && typeof r === "object" && isValidPgId(r.registrationId))
  ) {
    return { error: "Invalid request" }
  }
  if (!(await canManageEvent(userId, eventId, session?.user?.role))) return { error: "Unauthorized" }
  const text = reminderTextSchema.safeParse({ message })
  if (!text.success) return { error: text.error.issues[0].message }
  if (rows.length > MAX_REMINDER_BATCH_SIZE) return { error: `Max ${MAX_REMINDER_BATCH_SIZE} per batch` }
  if (rows.length === 0) return { sent: 0, failed: 0, skipped: 0, errors: [] }

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, title: true, slug: true },
  })
  if (!event) return { error: "Event not found" }

  // Validate the base URL once, up front — a misconfigured base must fail loudly
  // before we email anyone. The per-recipient success URL is built in the loop.
  const base = process.env.AUTH_URL || process.env.NEXTAUTH_URL || ""
  // Staff-only events (no slug) have no public page to link reminders to.
  if (!event.slug) return { error: "Set a slug on this event before sending reminders" }
  try {
    new URL(`/e/${event.slug}`, base)
  } catch {
    return { error: "Server misconfiguration: AUTH_URL is not set or invalid" }
  }

  const ids = Array.from(new Set(rows.map((r) => r.registrationId)))
  // Event-scoped fetch — a registration id from another event is filtered out
  // here (IDOR guard); status/email/amount are re-derived server-side, never
  // trusted from the client.
  const regs = await prisma.registration.findMany({
    where: { id: { in: ids }, eventId },
    select: { id: true, firstName: true, email: true, paymentStatus: true, totalAmount: true, publicToken: true },
  })
  const byId = new Map(regs.map((r) => [r.id, r]))

  const sentById = actorId(session)
  const churchName = await getChurchName()
  let sent = 0
  let failed = 0
  let skipped = 0
  const errors: { registrationId: number; error: string }[] = []

  const recent = await prisma.paymentReminderSend.findMany({
    where: { registrationId: { in: ids }, status: SendOutcome.SUCCESS, sentAt: { gte: new Date(Date.now() - REMINDER_COOLDOWN_MS) } },
    select: { registrationId: true },
  })
  const recentlyReminded = new Set([...recent.map((r) => r.registrationId), ...unrecordedRecentlySent(ids)])
  const reminderCtx = { eventTitle: event.title, eventSlug: event.slug, base, message: text.data.message, churchName, sentById, recentlyReminded }
  for (const registrationId of ids) {
    const outcome = await sendOneReminder(registrationId, byId.get(registrationId), reminderCtx)
    if (outcome.ok) {
      sent++
    } else {
      if (outcome.skipped) skipped++
      else failed++
      errors.push({ registrationId, error: outcome.error })
    }
  }

  // Audit-only batch summary of emails sent (per-send state lives in sendOneReminder), no paired audited mutation.
  await logAudit(sentById, "EVENT_PAYMENT_REMINDER_SENT", "Event", eventId, { sent, failed, skipped })
  revalidatePath(`/events/${eventId}/registrations`)
  revalidatePath(`/my-events/${eventId}/registrations`)
  return { sent, failed, skipped, errors }
}

/**
 * registrationId -> ISO timestamp of the latest SUCCESS reminder, for PENDING regs only. Editors or
 * the event's assigned organiser only.
 */
export async function lastRemindedAtByRegistration(eventId: number): Promise<Record<number, string>> {
  // Exported from a "use server" module = a callable endpoint. Gate it the same
  // as sendPaymentReminders — without this any authenticated session could
  // enumerate reminder activity for an arbitrary event. Unauthorized → empty
  // (the calling pages are already access-gated, so legit callers pass).
  const session = await auth()
  const userId = Number.parseInt(session?.user?.id ?? "", 10)
  if (Number.isNaN(userId) || !canEditOrOrganise(session?.user?.role)) return {}
  await assertFeature("events")
  if (!isValidPgId(eventId)) return {} // AUD-4-13
  if (!(await canManageEvent(userId, eventId, session?.user?.role))) return {}
  const grouped = await prisma.paymentReminderSend.groupBy({
    by: ["registrationId"],
    where: { status: SendOutcome.SUCCESS, registration: { eventId, paymentStatus: "PENDING" } },
    _max: { sentAt: true },
  })
  const out: Record<number, string> = {}
  for (const g of grouped) {
    if (g._max.sentAt) out[g.registrationId] = g._max.sentAt.toISOString()
  }
  return out
}
