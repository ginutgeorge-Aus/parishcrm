// Webhook completion for fundraiser card payments (sessions staged by
// `src/lib/fundraiserCheckout.ts`). Called from `completePaidCheckout` in
// `src/lib/stripeCheckout.ts`. No refunds: every "charged but not recorded"
// outcome keeps the money and alerts ops, like the ticket flow.
// A payment that lands after the hourly sweep marked its row EXPIRED is still
// recorded: entry and amount are both known, so there is nothing to resolve by hand.
// Unless a full refund arrived first: that closes the EXPIRED row UNFULFILLED
// (stripeCheckout.ts checkoutInFlight), so the late completion records nothing.
import type Stripe from "stripe"
import { prisma } from "@/lib/prisma"
import { toCents } from "@/lib/formatting"
import { sessionChargeMatches, toStripeAmount } from "@/lib/stripeAmount"
import { entryTotals } from "@/lib/fundraiserMath"
import { notifyStripeAlert } from "@/lib/notifications"
import { logAudit, logAuditTx } from "@/lib/audit"
import { serializableWrite } from "@/lib/serializableWrite"
import { isP2002, isP2034 } from "@/lib/validation"
// Value import (isolation-level enum), not the @/lib/prisma re-export — see serializableWrite.ts.
import { Prisma } from "@/lib/generated/prisma/client"
import type { CheckoutStatus } from "@/lib/generated/prisma/enums"

// After a failed attempt, give Stripe's retry room before the hourly sweep
// could expire the row (mirrors stripeCheckout.ts).
const RETRY_EXPIRY_MS = 31 * 60 * 1000

// Staging statuses a paid delivery may still claim. EXPIRED is claimable because
// the sweep only means "abandoned by the clock", not "cannot have been paid"
// (late completion, delayed or retried webhook). COMPLETED/UNFULFILLED are terminal.
const CLAIMABLE = { in: ["OPEN", "EXPIRED"] as CheckoutStatus[] }

/** Staged CheckoutSession fields the fundraiser branch needs. */
export type FundraiserStaging = {
  id: number
  status: string
  fundraiserEntryId: number | null
  totalAmount: Prisma.Decimal | string | number
  surchargeCents: number
}

type Outcome =
  | { kind: "lost" }
  | { kind: "missing" }
  | { kind: "recorded"; paymentId: number; entryId: number; overpaidCents: number; shortCents: number }

/**
 * Normalise a Stripe expandable PaymentIntent reference to its id.
 * @param pi string id, expanded object, or null
 * @returns the id, or null when absent
 */
function piOf(pi: string | { id: string } | null | undefined): string | null {
  if (!pi) return null
  return typeof pi === "string" ? pi : pi.id
}

/**
 * Terminalise an OPEN/EXPIRED row without recording a payment. Doubles as the
 * claim: only one delivery flips it to UNFULFILLED.
 * @param stagingId CheckoutSession id
 * @returns true when this delivery owned the transition
 */
async function claimUnfulfilled(stagingId: number): Promise<boolean> {
  const r = await prisma.checkoutSession.updateMany({
    where: { id: stagingId, status: CLAIMABLE },
    data: { status: "UNFULFILLED", completedAt: new Date() },
  })
  return r.count > 0
}

/**
 * Lock the entry, claim the staging row (OPEN/EXPIRED→COMPLETED) and insert the ONLINE
 * payment in one Serializable transaction. The entry lock serialises with
 * `deleteEntry`, so an entry cannot vanish between claim and insert, and a
 * failure rolls the claim back so Stripe's retry can try again.
 *
 * Why Serializable: `recordPayment` / `updateEntryQuantity` run Serializable
 * and take the same FOR UPDATE lock, but their snapshot is fixed when the
 * lock statement starts, before it waits on ours — so the row lock alone does
 * not make them see this insert. SSI only catches that read/write conflict when
 * both sides are Serializable; under Read Committed here a staff payment could
 * commit against a stale balance (silent overpay). A conflict now aborts one
 * side with P2034; on this side the caller returns 500 so Stripe redelivers.
 * @param stagingId CheckoutSession id
 * @param entryId FundraiserEntry id the caller read from the staging row; superseded
 *   by the row's current entry id when a family merge folded it meanwhile
 * @param amount base amount (charge minus card fee) as staged
 * The audit row is written by the caller after commit, on purpose: the money is
 * already captured by Stripe, so an audit failure must never roll back (and
 * keep 500-ing) the payment record. In Postgres a failed statement aborts the
 * whole transaction, so an in-tx audit cannot be caught and skipped.
 * @param paymentRef Stripe PaymentIntent id (unique per payment)
 * @returns what happened
 */
async function claimAndRecord(
  stagingId: number,
  entryId: number,
  amount: FundraiserStaging["totalAmount"],
  paymentRef: string | null,
): Promise<Outcome> {
  return prisma.$transaction(async (tx) => {
    // A family merge may have folded the staged entry into another one after
    // the caller read the staging row (it repoints the row, then deletes the
    // old entry). Re-read the row's current entry inside this transaction so a
    // fold that committed first is followed, not reported as a missing entry.
    // A merge still in flight blocks the lock below and then aborts this
    // Serializable tx with P2034, so Stripe's retry re-reads the new entry.
    const current = await tx.checkoutSession.findUnique({ where: { id: stagingId }, select: { fundraiserEntryId: true } })
    const liveEntryId = current?.fundraiserEntryId ?? entryId
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    const locked = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "FundraiserEntry" WHERE id = ${liveEntryId} FOR UPDATE` // nosemgrep: crm-no-raw-sql
    const claim = await tx.checkoutSession.updateMany({
      where: { id: stagingId, status: CLAIMABLE },
      data: locked.length === 0
        ? { status: "UNFULFILLED", completedAt: new Date() }
        : { status: "COMPLETED", completedAt: new Date() },
    })
    if (claim.count === 0) return { kind: "lost" as const }
    if (locked.length === 0) return { kind: "missing" as const }
    const entry = await tx.fundraiserEntry.findUnique({
      where: { id: liveEntryId },
      select: { quantity: true, unitPrice: true, payments: { select: { amount: true } } },
    })
    if (!entry) return { kind: "missing" as const }
    const { remainingCents } = entryTotals(entry, entry.payments)
    const created = await tx.fundraiserPayment.create({
      data: {
        entryId: liveEntryId,
        amount,
        method: "ONLINE",
        paidAt: new Date(),
        stripePaymentRef: paymentRef,
        recordedById: null,
      },
      select: { id: true },
    })
    const overpaidCents = Math.max(0, toCents(amount) - remainingCents)
    // A checkout is staged for the full balance, so a shortfall means the
    // balance rose after it was priced (stale checkout that was not expired).
    const shortCents = Math.max(0, remainingCents - toCents(amount))
    return { kind: "recorded" as const, paymentId: created.id, entryId: liveEntryId, overpaidCents, shortCents }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
}

/**
 * Leave the staging row OPEN for Stripe's retry, pushing its expiry past the
 * retry window so the hourly sweep does not expire it first.
 * @param stagingId CheckoutSession id
 */
async function extendForRetry(stagingId: number): Promise<void> {
  await prisma.checkoutSession.updateMany({
    where: { id: stagingId, status: "OPEN" },
    data: { expiresAt: new Date(Date.now() + RETRY_EXPIRY_MS) },
  })
}

/**
 * Settle a paid fundraiser Checkout Session: record one ONLINE payment for the
 * base amount (charge minus the snapshotted card fee). Idempotent across Stripe
 * redeliveries (atomic claim + unique `stripePaymentRef`). A row the sweep
 * already marked EXPIRED is still claimed and recorded (late payment), unless a full
 * refund closed it UNFULFILLED first (then nothing is recorded). An amount mismatch or
 * a deleted entry records nothing and alerts ops. An overpayment (a cash/bank
 * payment cleared the balance first) is still recorded, and ops is alerted.
 * So is a shortfall (a stale checkout priced before the balance rose, whose
 * expiry failed): recorded, flagged in the audit row, and alerted so the rest is collected.
 * A serialization conflict (P2034) with a concurrent staff write returns 500
 * without an alert: the claim rolled back and Stripe redelivers.
 * @param session the paid Stripe Checkout Session
 * @param staging the staged CheckoutSession row for it
 * @returns HTTP status for the webhook response (500 = let Stripe retry)
 */
export async function completeFundraiserPayment(
  session: Stripe.Checkout.Session,
  staging: FundraiserStaging,
): Promise<{ status: number }> {
  // COMPLETED/UNFULFILLED: already handled by an earlier delivery, or (UNFULFILLED)
  // fully refunded while EXPIRED: a refunded charge must not be recorded as paid.
  if (staging.status !== "OPEN" && staging.status !== "EXPIRED") return { status: 200 }
  if (staging.status === "EXPIRED") {
    console.warn(`Stripe webhook: paid fundraiser session ${session.id} matched an EXPIRED staging row; recording it anyway`)
  }

  const pi = piOf(session.payment_intent)
  const expectedCents = toCents(staging.totalAmount) + staging.surchargeCents
  if (!sessionChargeMatches(session, expectedCents)) {
    if (await claimUnfulfilled(staging.id)) {
      console.error(`Stripe webhook: fundraiser amount mismatch (charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)}) for PI ${pi ?? "?"}; no payment recorded`)
      await notifyStripeAlert(
        "fundraiser card payment: amount mismatch — money retained",
        `Charged ${session.amount_total} ${session.currency ?? "?"}, expected ${toStripeAmount(expectedCents)} (session ${session.id}). No fundraiser payment recorded; resolve manually.`,
      )
    }
    return { status: 200 }
  }

  const entryId = staging.fundraiserEntryId
  if (entryId == null) {
    if (await claimUnfulfilled(staging.id)) await alertEntryMissing(session.id)
    return { status: 200 }
  }

  let outcome: Outcome
  try {
    outcome = await claimAndRecord(staging.id, entryId, staging.totalAmount, pi)
  } catch (err) {
    if (isP2002(err)) {
      // This PaymentIntent is already recorded: a benign redelivery. The tx
      // rolled the claim back, so close the row now.
      await prisma.checkoutSession.updateMany({
        where: { id: staging.id, status: CLAIMABLE },
        data: { status: "COMPLETED", completedAt: new Date() },
      })
      return { status: 200 }
    }
    if (isP2034(err)) {
      // Lost a Serializable conflict with a concurrent staff payment/quantity
      // edit on this entry. The claim rolled back; Stripe's retry re-reads the
      // committed balance. Transient, so no ops alert.
      console.warn(`Stripe webhook: fundraiser payment for session ${session.id} hit a serialization conflict; Stripe will retry`)
      await extendForRetry(staging.id)
      return { status: 500 }
    }
    console.error(`Stripe webhook: recording fundraiser payment for session ${session.id} failed; Stripe will retry`, err)
    await notifyStripeAlert(
      "fundraiser card payment: record failed — Stripe retrying",
      `Session ${session.id}: payment settled but recording it threw (${err instanceof Error ? err.message : String(err)}). Row left OPEN for Stripe retry; if retries exhaust, record it manually.`,
    )
    await extendForRetry(staging.id)
    return { status: 500 }
  }

  if (outcome.kind === "missing") await alertEntryMissing(session.id)
  if (outcome.kind !== "recorded") return { status: 200 }

  await auditOnlinePayment(session.id, outcome, staging)
  if (outcome.overpaidCents > 0) {
    await notifyStripeAlert(
      "fundraiser card payment: entry overpaid",
      `Session ${session.id}: card payment recorded on fundraiser entry ${outcome.entryId}, which is now overpaid by ${outcome.overpaidCents} cents (another payment cleared it first). Review whether to refund.`,
    )
  } else if (outcome.shortCents > 0) {
    await notifyStripeAlert(
      "fundraiser card payment: stale checkout paid",
      `Session ${session.id}: card payment recorded on fundraiser entry ${outcome.entryId}, but it was priced before the balance changed; ${outcome.shortCents} cents is still owed${staging.status === "EXPIRED" ? " (staging row was already EXPIRED)" : ""}. Check the entry and collect the rest.`,
    )
  }
  return { status: 200 }
}

/**
 * Best-effort FUNDRAISER_PAYMENT_ONLINE audit after the payment committed. A
 * failure is logged and alerted (so the gap can be backfilled) but never fails
 * the webhook: the payment row is the source of truth for captured money.
 * @param sessionId Stripe Checkout Session id
 * @param outcome the recorded payment
 * @param staging staged amounts (base + card fee)
 */
async function auditOnlinePayment(
  sessionId: string,
  outcome: { paymentId: number; entryId: number; overpaidCents: number; shortCents: number },
  staging: FundraiserStaging,
): Promise<void> {
  try {
    await logAudit(null, "FUNDRAISER_PAYMENT_ONLINE", "FundraiserPayment", outcome.paymentId, {
      entryId: outcome.entryId,
      amountCents: toCents(staging.totalAmount),
      surchargeCents: staging.surchargeCents,
      overpaidCents: outcome.overpaidCents,
      shortCents: outcome.shortCents,
      // Paid on a row already EXPIRED (by the clock sweep or a stale-price expiry): flag for reconcile.
      lateOnExpiredRow: staging.status === "EXPIRED",
    })
  } catch (err) {
    console.error(`Stripe webhook: fundraiser payment ${outcome.paymentId} recorded but its audit row failed`, err instanceof Error ? err.message : err)
    try {
      await notifyStripeAlert(
        "fundraiser card payment: audit row missing",
        `Session ${sessionId}: payment ${outcome.paymentId} on entry ${outcome.entryId} was recorded, but writing its audit row failed. Backfill the audit entry.`,
      )
    } catch {
      // Alerting is best-effort too; the console error above remains.
    }
  }
}

/**
 * Alert ops that a fundraiser card payment settled for an entry that no longer exists.
 * @param sessionId Stripe Checkout Session id
 */
async function alertEntryMissing(sessionId: string): Promise<void> {
  console.error(`Stripe webhook: paid fundraiser session ${sessionId} has no entry (deleted?); no payment recorded, money retained`)
  await notifyStripeAlert(
    "fundraiser card payment: entry missing — money retained",
    `Session ${sessionId}: payment settled but its fundraiser entry no longer exists. No payment recorded; resolve manually.`,
  )
}

/** Result of {@link reverseFundraiserPayment}. */
export type ReverseResult =
  | { kind: "reversed"; paymentId: number; entryId: number }
  | { kind: "none" }
  | { kind: "busy" }

/**
 * Remove the ONLINE payment for a fully refunded PaymentIntent (AUD-4-04). The Stripe
 * event is authoritative, so the row goes in one Serializable transaction together with a
 * null-actor audit row (a failed audit rolls the removal back and Stripe redelivers).
 * The staging CheckoutSession row stays COMPLETED on purpose: a replayed
 * `checkout.session.completed` then returns early and cannot re-insert the payment.
 * Idempotent: a second delivery finds no row and returns `none`.
 * @param pi Stripe PaymentIntent id (the payment's `stripePaymentRef`)
 * @param reason why it is reversed (only "refund" today; disputes stay alert-only)
 * @returns reversed (with ids), none (nothing to remove), or busy (conflicts; caller returns 500)
 */
export async function reverseFundraiserPayment(pi: string, reason: "refund"): Promise<ReverseResult> {
  const out = await serializableWrite<ReverseResult>(async (tx) => {
    const payment = await tx.fundraiserPayment.findUnique({
      where: { stripePaymentRef: pi },
      select: { id: true, entryId: true, amount: true },
    })
    if (!payment) return { kind: "none" as const }
    const del = await tx.fundraiserPayment.deleteMany({ where: { id: payment.id, stripePaymentRef: pi } })
    if (del.count === 0) return { kind: "none" as const }
    await logAuditTx(tx, null, "FUNDRAISER_PAYMENT_REFUNDED", "FundraiserPayment", payment.id, {
      entryId: payment.entryId,
      amount: String(payment.amount),
      stripePaymentRef: pi,
    })
    return { kind: "reversed" as const, paymentId: payment.id, entryId: payment.entryId }
  }, { error: "busy" })
  if ("error" in out) {
    console.warn(`Stripe webhook: ${reason} reversal of fundraiser payment for PI ${pi} hit repeated conflicts; Stripe will retry`)
    return { kind: "busy" }
  }
  return out
}
