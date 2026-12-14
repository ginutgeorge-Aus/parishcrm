import { auth } from "@/auth"
import { redirect, notFound } from "next/navigation"
import { EventStatusBadge } from "@/components/events/EventStatusBadge"
import { isRegistrationClosed } from "@/lib/eventClose"
import { prisma } from "@/lib/prisma"
import { canEdit, canViewPeople, isAdmin } from "@/lib/roleGuard"
import { resetEventRegistrations, lastRemindedAtByRegistration } from "@/lib/actions/registration"
import { DeleteEventButton } from "@/components/events/DeleteEventButton"
import { safeDecrypt } from "@/lib/crypto"
import { toFloat } from "@/lib/utils"
import { formatSydneyDate } from "@/lib/dates"
import Link from "next/link"
import { RegistrationStats } from "@/components/events/RegistrationStats"
import { getEventRegistrationRollup } from "@/lib/reports/eventRegistrationRollup"
import { owesPayment } from "@/lib/registrationPayment"
import { EventAnalytics } from "@/components/events/EventAnalytics"
import { fillRates, revenueByType, regsOverTime } from "@/lib/reports/eventAnalytics"
import { RegistrationsTable } from "@/components/events/RegistrationsTable"
import { ExportButtons } from "@/components/events/ExportButtons"
import { SendPaymentRemindersClient } from "@/components/events/SendPaymentRemindersClient"
import type { PendingReminderRow } from "@/components/events/SendPaymentRemindersClient"
import { isEventEnded } from "@/lib/eventClose"
import { VolunteerViewToggle } from "@/components/events/VolunteerViewToggle"
import { EventManagersPanel } from "@/components/events/EventManagersPanel"
import { listAssignableOrganisers } from "@/lib/actions/eventAccess"
import { PageHeader } from "@/components/shared/PageHeader"
import { Button } from "@/components/ui/button"
import { parseRouteId } from "@/lib/validation"
import { actorId } from "@/lib/actor"
import { logAudit } from "@/lib/audit"
import { auditIpFromHeaders } from "@/lib/clientIp"
import { headers } from "next/headers"

// Defensive cap on the registration rows we decrypt (email/phone) and ship to
// the client table. Church events run to the hundreds; 2000 is headroom.
// Headline stats + revenue come from a DB groupBy below so they stay exact past
// the cap, and the table shows a "newest N of M" notice when truncated.
const EVENT_REGISTRATIONS_CAP = 2000

type Props = { params: Promise<{ id: string }> }

/**
 * Renders the registrations page for an event, handling authentication, data fetching, and UI rendering.
 * @param props - Readonly Props object containing params with the event ID.
 * @returns A React component displaying event registrations, analytics, and management tools.
 */
export default async function RegistrationsPage(props: Readonly<Props>) {
  const params = await props.params;
  const session = await auth()
  if (!session) redirect("/login")
  if (!canViewPeople(session.user.role)) redirect("/")

  const eventId = parseRouteId(params.id) ?? notFound()

  // Rollup (one RepeatableRead tx) runs alongside the page loads, not after them.
  const [event, rollup, lastReminded] = await Promise.all([
    prisma.event.findUnique({
      where: { id: eventId },
      include: {
        ticketTypes: {
          include: {
            // Exclude cancelled registrations from tickets-sold + fill-rate
            // counts (matches capacity check, which filters `not: CANCELLED`).
            registrationItems: {
              where: { registration: { paymentStatus: { not: "CANCELLED" } } },
              select: { quantity: true },
            },
          },
        },
        registrations: {
          include: {
            items: { include: { attendees: { select: { name: true } }, ticketType: { select: { name: true } } } },
          },
          orderBy: { createdAt: "desc" },
          take: EVENT_REGISTRATIONS_CAP,
        },
        _count: { select: { waitlist: true, checkoutSessions: true } },
      },
    }),
    getEventRegistrationRollup(eventId),
    lastRemindedAtByRegistration(eventId),
  ])
  if (!event) notFound()

  // Decrypts registrant PII for display — audit on access, matching the print and CSV exports.
  await logAudit(actorId(session), "VIEW_EVENT_REGISTRATIONS", "Event", eventId, { eventTitle: event.title }, auditIpFromHeaders(await headers()))

  const [managers, assignable] = canEdit(session.user.role)
    ? await Promise.all([
        prisma.eventManager.findMany({
          where: { eventId },
          select: { user: { select: { id: true, name: true, email: true } } },
        }).then((rows) => rows.map((r) => r.user)),
        listAssignableOrganisers(),
      ])
    : [[], []]

  // Headline stats come from a DB rollup over ALL registrations, not the capped
  // list above — so total/paid/cancelled/revenue stay exact even when the table
  // is truncated.
  const { total: totalRegistrations, paid: paidCount, cancelled, free: freeCount, revenue, cardRevenue, transferRevenue } = rollup

  const ticketsSold = event.ticketTypes.map(tt => ({
    name: tt.name,
    count: tt.registrationItems.reduce((s, i) => s + i.quantity, 0),
  }))

  // Analytics charts iterate the loaded (capped) registration list. At church
  // scale this is always the full set; only a >2000-registration event would see
  // the charts reflect the newest 2000 (the exact headline figures above and the
  // CSV export remain complete).
  const analyticsFill = fillRates(event.ticketTypes)
  const analyticsRevenue = revenueByType(event.registrations)
  const analyticsTime = regsOverTime(event.registrations.filter(r => r.paymentStatus !== "CANCELLED"))

  const reminderRows: PendingReminderRow[] = event.registrations
    .filter((r) => owesPayment(r))
    .map((r) => ({
      registrationId: r.id,
      name: `${r.firstName} ${r.lastName}`.trim(),
      email: r.email ? safeDecrypt(r.email) : null,
      amountDue: toFloat(r.totalAmount),
      lastRemindedAt: lastReminded[r.id] ?? null,
    }))

  // Bound reset action — only ever invoked by the ADMIN-draft button below;
  // the action re-checks both guards server-side regardless.
  async function resetAction(): Promise<{ error?: string } | undefined> {
    "use server"
    return resetEventRegistrations(eventId)
  }

  return (
    <div className="p-6">
      <PageHeader
        className="mb-6"
        align="start"
        eyebrow={
          <Link href="/events" className="text-xs text-muted-foreground hover:text-foreground mb-1 inline-block">
            ← Events
          </Link>
        }
        title={event.title}
        description={event.date ? formatSydneyDate(event.date) : (event.recursLabel || "Recurring")}
        actions={
          <>
          {canEdit(session.user.role) ? (
            <>
              <Button asChild variant="outline" size="sm">
                <Link href={`/events/${eventId}/check-in`}>Check-in</Link>
              </Button>
              <Button asChild variant="outline" size="sm">
                <Link href={`/events/${eventId}/waitlist`}>Waitlist</Link>
              </Button>
              <ExportButtons eventId={eventId} slug={event.slug} />
              {/* Reminder emails link to the public /e/<slug> pay page, so staff-only events skip them. */}
              {event.slug && <SendPaymentRemindersClient eventId={event.id} eventTitle={event.title} rows={reminderRows} />}
              {!event.isPublished && isAdmin(session.user.role) && (
                <DeleteEventButton
                  action={resetAction}
                  variant="outline"
                  confirmMessage={`Delete all ${totalRegistrations} registration(s), ${event._count.waitlist} waitlist entr(y/ies) and ${event._count.checkoutSessions} checkout session(s) for this draft event? This cannot be undone.`}
                >
                  Reset registrations
                </DeleteEventButton>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">Exporting requires an editor role.</p>
          )}
          <EventStatusBadge isPublished={event.isPublished} registrationClosed={isRegistrationClosed(event)} />
          </>
        }
      />

      {canEdit(session.user.role) && event.slug && (
        <VolunteerViewToggle eventId={eventId} slug={event.slug} initialEnabled={event.volunteerToken !== null} expired={isEventEnded(event)} />
      )}

      {canEdit(session.user.role) && (
        <EventManagersPanel eventId={eventId} managers={managers} assignable={assignable} />
      )}

      <RegistrationStats
        total={totalRegistrations}
        paid={paidCount}
        cancelled={cancelled}
        free={freeCount}
        revenue={revenue}
        cardRevenue={cardRevenue}
        transferRevenue={transferRevenue}
        ticketsSold={ticketsSold}
      />

      <EventAnalytics
        fillRates={analyticsFill}
        revenueByType={analyticsRevenue}
        regsOverTime={analyticsTime}
      />

      <RegistrationsTable
        registrations={event.registrations.map(r => ({
          ...r,
          email: r.email ? safeDecrypt(r.email) : "",
          phone: r.phone ? safeDecrypt(r.phone) : null,
          totalAmount: Number.parseFloat(r.totalAmount.toString()),
        }))}
        total={totalRegistrations}
        eventId={eventId}
        canEdit={canEdit(session.user.role)}
      />
    </div>
  )
}
