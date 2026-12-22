import "server-only"
import { prisma } from "@/lib/prisma"
import { safeDecrypt } from "@/lib/crypto"
import { sendWaitlistSeatEmail } from "@/lib/email"
import { getChurchName } from "@/lib/emailTemplateStore"
import { logger } from "@/lib/logger"
import { isRegistrationClosed } from "@/lib/eventClose"

/** Extra candidates fetched beyond the free seats so a failing address does not block the queue. */
const CANDIDATE_BUFFER = 10

/**
 * Number of seats on a capacity-limited ticket type that are neither taken by an
 * active registration nor already offered to a notified waitlist entrant.
 * @param eventId - Event.id
 * @param ticketTypeId - TicketType.id
 * @param capacity - the ticket type's capacity
 * @returns free seats, never negative
 */
async function freeSeats(eventId: number, ticketTypeId: number, capacity: number): Promise<number> {
  const agg = await prisma.registrationItem.aggregate({
    where: { ticketTypeId, registration: { paymentStatus: { not: "CANCELLED" } } },
    _sum: { quantity: true },
  })
  const taken = agg._sum.quantity ?? 0
  // Notified entrants hold a seat until they register (same rule as reactivation).
  const notified = await prisma.waitlist.findMany({
    where: { eventId, ticketTypeId, notifiedAt: { not: null }, anonymizedAt: null },
    select: { emailHash: true },
  })
  const hashes = notified.map((w) => w.emailHash).filter((h): h is string => h != null)
  const registered = hashes.length
    ? await prisma.registration.findMany({
        where: { eventId, emailHash: { in: hashes }, paymentStatus: { not: "CANCELLED" }, items: { some: { ticketTypeId } } },
        select: { emailHash: true },
      })
    : []
  const done = new Set(registered.map((r) => r.emailHash))
  const offered = notified.filter((w) => !w.emailHash || !done.has(w.emailHash)).length
  return Math.max(0, capacity - taken - offered)
}

type CapType = { name: string; capacity: number }
type NotifyCtx = { eventId: number; eventTitle: string; eventUrl: string; churchName: string }

/** Public event title + URL, or null for staff-only (no slug), closed or unresolvable events. */
async function resolveEventUrl(eventId: number): Promise<{ title: string; url: string } | null> {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { title: true, slug: true, registrationClosed: true, registrationDeadline: true } })
  const base = process.env.AUTH_URL || process.env.NEXTAUTH_URL || ""
  // Staff-only events have no public page to link to; a closed event cannot take the registration.
  if (!event?.slug || isRegistrationClosed(event)) return null
  try {
    return { title: event.title, url: new URL(`/e/${event.slug}`, base).toString() }
  } catch {
    return null
  }
}

/** Capacity-limited ticket types held by a registration, keyed by ticketTypeId. */
async function capacityLimitedTypes(registrationId: number): Promise<Map<number, CapType>> {
  const items = await prisma.registrationItem.findMany({
    where: { registrationId },
    select: { ticketTypeId: true, ticketType: { select: { name: true, capacity: true } } },
  })
  const types = new Map<number, CapType>()
  for (const i of items) {
    if (i.ticketType.capacity != null) types.set(i.ticketTypeId, { name: i.ticketType.name, capacity: i.ticketType.capacity })
  }
  return types
}

/** Claim one entrant, email them, and release the claim if the send fails. @returns true if emailed. */
async function claimAndSend(w: { id: number; name: string; email: string }, tt: CapType, ctx: NotifyCtx): Promise<boolean> {
  // Atomic claim: a concurrent cancel or manual notify cannot double-send.
  const claim = await prisma.waitlist.updateMany({ where: { id: w.id, notifiedAt: null }, data: { notifiedAt: new Date() } })
  if (claim.count === 0) return false
  try {
    await sendWaitlistSeatEmail(safeDecrypt(w.email), {
      churchName: ctx.churchName,
      eventTitle: ctx.eventTitle,
      recipientName: w.name,
      ticketName: tt.name,
      eventUrl: ctx.eventUrl,
    })
    return true
  } catch {
    // Never log the raw error: SMTP messages embed the recipient address.
    logger.error("[waitlist] seat email failed", { waitlistId: w.id })
    await prisma.waitlist.updateMany({ where: { id: w.id }, data: { notifiedAt: null } })
    return false
  }
}

/** Email up to the free seats' worth of oldest un-notified entrants for one ticket type. @returns emails sent */
async function notifyForType(ticketTypeId: number, tt: CapType, ctx: NotifyCtx): Promise<number> {
  const free = await freeSeats(ctx.eventId, ticketTypeId, tt.capacity)
  if (free <= 0) return 0
  const entrants = await prisma.waitlist.findMany({
    where: { eventId: ctx.eventId, ticketTypeId, notifiedAt: null, anonymizedAt: null },
    orderBy: { createdAt: "asc" },
    take: free + CANDIDATE_BUFFER,
    select: { id: true, name: true, email: true },
  })
  let sentForType = 0
  for (const w of entrants) {
    if (sentForType >= free) break
    if (await claimAndSend(w, tt, ctx)) sentForType++
  }
  return sentForType
}

/**
 * After a registration is cancelled, email the oldest not-yet-notified waitlist
 * entrants (one per free seat) for each capacity-limited ticket type the
 * registration held, and mark them notified. Skipped when registration is closed.
 * A failing address is released and the next entrant is tried. Best effort: never throws, so a mail
 * or DB problem cannot fail the cancellation. An entry is claimed (notifiedAt set)
 * before sending and released again if the send fails, so it is retried later.
 * @param eventId - Event.id the registration belonged to
 * @param registrationId - the cancelled Registration.id
 * @returns the number of entrants emailed
 */
export async function notifyWaitlistAfterCancel(eventId: number, registrationId: number): Promise<number> {
  try {
    const event = await resolveEventUrl(eventId)
    if (!event) return 0
    const types = await capacityLimitedTypes(registrationId)
    if (types.size === 0) return 0

    const ctx: NotifyCtx = { eventId, eventTitle: event.title, eventUrl: event.url, churchName: await getChurchName() }
    let sent = 0
    for (const [ticketTypeId, tt] of types) {
      sent += await notifyForType(ticketTypeId, tt, ctx)
    }
    return sent
  } catch {
    logger.error("[waitlist] auto-notify failed", { eventId, registrationId })
    return 0
  }
}
