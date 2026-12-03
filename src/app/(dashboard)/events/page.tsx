import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { redirect } from "next/navigation"
import Link from "next/link"
import { formatSydneyDate } from "@/lib/dates"
import { canEdit, isAdmin, canViewPeople, canViewFundraiserTotals } from "@/lib/roleGuard"
import { deleteEvent } from "@/lib/actions/event"
import { DeleteEventButton } from "@/components/events/DeleteEventButton"
import { ResyncEventsButton } from "@/components/events/ResyncEventsButton"
import { WebsiteSyncWarning } from "@/components/events/WebsiteSyncWarning"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { fmtAUD } from "@/lib/formatting"
import { rollupEventStats } from "@/lib/eventStats"
import { isWebsiteSyncConfigured } from "@/lib/websiteSync"
import { EmptyState } from "@/components/shared/EmptyState"
import { CalendarDays } from "lucide-react"

export default async function EventsPage(
  props: Readonly<{
    searchParams: Promise<{ filter?: string; sync?: string }>
  }>
) {
  const searchParams = await props.searchParams;
  const session = await auth()
  if (!session) redirect("/login")
  // Events list shows registration counts + ticket revenue — member-facing data.
  // AUDITOR is accounting-only, so gate on canViewPeople like other people lists.
  if (!canViewPeople(session.user.role)) redirect("/")

  const now = new Date()
  const filter = searchParams.filter ?? "upcoming"

  const events = await prisma.event.findMany({
    where:
      filter === "upcoming"
        ? { OR: [{ date: { gte: now } }, { kind: "recurring" }] }
        : filter === "past"
        ? { date: { lt: now } }
        : undefined,
    // date is nullable for recurring events — pin them after dated rows with a
    // stable secondary key, otherwise NULL ordering varies between page loads.
    orderBy: [
      { date: { sort: filter === "past" ? "desc" : "asc", nulls: "last" } },
      { id: "asc" },
    ],
    include: {
      // Only the ticketType ids — enough to roll per-ticketType sold counts back
      // up to their event. Revenue + tickets-sold are aggregated in the DB below
      // instead of loading every registration/registrationItem row.
      ticketTypes: { select: { id: true } },
    },
  })

  const eventIds = events.map((e) => e.id)
  const ttToEvent = new Map<number, number>()
  for (const e of events) for (const tt of e.ticketTypes) ttToEvent.set(tt.id, e.id)
  const ticketTypeIds = [...ttToEvent.keys()]

  // Empty list: tell "no events at all" (offer New event) apart from "none in
  // this tab" (offer View all). Only queried when the list is empty, and run
  // alongside the rollups so it adds no round trip.
  const [revenueRows, soldRows, anyEventRow] = await Promise.all([
    eventIds.length
      ? prisma.registration.groupBy({
          by: ["eventId"],
          where: { eventId: { in: eventIds }, paymentStatus: "PAID" },
          _sum: { totalAmount: true },
        })
      : Promise.resolve([]),
    ticketTypeIds.length
      ? prisma.registrationItem.groupBy({
          by: ["ticketTypeId"],
          // Cancelled registrations must not count toward tickets sold (#bug:
          // matches capacity check, which filters `not: CANCELLED`).
          where: { ticketTypeId: { in: ticketTypeIds }, registration: { paymentStatus: { not: "CANCELLED" } } },
          _sum: { quantity: true },
        })
      : Promise.resolve([]),
    events.length === 0 && filter !== "all"
      ? prisma.event.findFirst({ select: { id: true } })
      : Promise.resolve(null),
  ])
  const hasAnyEvents = events.length > 0 || (filter !== "all" && anyEventRow !== null)

  const eventStats = rollupEventStats(ttToEvent, revenueRows, soldRows)
  const statsFor = (id: number) => eventStats.get(id) ?? { ticketsSold: 0, revenue: 0 }

  return (
    <div className="p-6">
      {searchParams.sync === "failed" && <WebsiteSyncWarning />}
      <div className="flex justify-between items-center mb-6">
        <h1 className="text-2xl font-bold text-foreground">Events</h1>
        <div className="flex items-center gap-3">
          {isAdmin(session.user.role) && isWebsiteSyncConfigured() && <ResyncEventsButton />}
          {/* With no events at all the empty state carries New event. */}
          {canEdit(session.user.role) && hasAnyEvents && (
            <Button asChild>
              <Link href="/events/new">New event</Link>
            </Button>
          )}
        </div>
      </div>

      {/* Filter tabs */}
      <div className="flex gap-2 mb-4">
        {["upcoming", "past", "all"].map(f => (
          <Button
            key={f}
            asChild
            size="sm"
            variant={filter === f ? "default" : "outline"}
            className="capitalize"
          >
            <Link href={`/events?filter=${f}`}>{f}</Link>
          </Button>
        ))}
      </div>

      {events.length === 0 && (
        hasAnyEvents ? (
          <EmptyState
            icon={CalendarDays}
            headingLevel={2}
            title={`No ${filter === "past" ? "past" : "upcoming"} events`}
            description="Switch tabs to see the rest of your events."
            actions={[{ label: "View all events", href: "/events?filter=all", variant: "outline" }]}
          />
        ) : (
          <EmptyState
            icon={CalendarDays}
            headingLevel={2}
            title="No events yet"
            description="Create an event to take registrations, sell tickets and check people in."
            actions={canEdit(session.user.role) ? [{ label: "New event", href: "/events/new" }] : []}
          />
        )
      )}

      {/* Mobile: stacked cards */}
      {events.length > 0 && (
      <ul className="space-y-3 md:hidden">
        {events.map(event => {
          const { ticketsSold, revenue } = statsFor(event.id)
          return (
            <li key={event.id} className="rounded-lg border bg-card p-4">
              <div className="flex items-start justify-between gap-2">
                <span className="truncate font-semibold text-foreground" title={event.title}>{event.title}</span>
                <Badge
                  className={
                    event.isPublished
                      ? "bg-income/10 text-income shrink-0"
                      : "bg-muted text-muted-foreground shrink-0"
                  }
                >
                  {event.isPublished ? "Published" : "Draft"}
                </Badge>
              </div>
              <div className="mt-1 text-sm text-muted-foreground">
                {event.date ? formatSydneyDate(event.date) : (event.recursLabel || "Recurring")}
                {ticketsSold > 0 && ` · ${ticketsSold} ticket${ticketsSold === 1 ? "" : "s"}`}
                {revenue > 0 && ` · ${fmtAUD(revenue)}`}
              </div>
              <div className="mt-2 flex items-center gap-1">
                {canViewPeople(session.user.role) && (
                  <Button asChild variant="link" size="xs" className="px-0">
                    <Link href={`/events/${event.id}/registrations`}>Registrations</Link>
                  </Button>
                )}
                {canViewFundraiserTotals(session.user.role) && (
                  <Button asChild variant="link" size="xs">
                    <Link href={`/events/${event.id}/fundraiser`}>Fundraiser</Link>
                  </Button>
                )}
                {canEdit(session.user.role) && (
                  <Button asChild variant="link" size="xs" className="text-muted-foreground">
                    <Link href={`/events/${event.id}/edit`}>Edit</Link>
                  </Button>
                )}
                {isAdmin(session.user.role) && (
                  <DeleteEventButton
                    action={deleteEvent.bind(null, event.id)}
                    size="xs"
                    confirmMessage="Delete this event?"
                  />
                )}
              </div>
            </li>
          )
        })}
      </ul>
      )}

      {/* Desktop: table */}
      {events.length > 0 && (
      <div className="hidden md:block bg-card rounded-xl border border-border overflow-x-auto">
        <Table aria-label="Events">
          <TableHeader className="bg-muted">
            <TableRow>
              {["Event", "Date", "Status", "Tickets sold", "Revenue", "Actions"].map(h => (
                <TableHead key={h} className="text-xs font-semibold text-muted-foreground">
                  {h}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {events.map(event => {
              const { ticketsSold, revenue } = statsFor(event.id)

              return (
                <TableRow key={event.id}>
                  <TableCell className="max-w-[20rem] truncate font-semibold text-foreground" title={event.title}>{event.title}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {event.date ? formatSydneyDate(event.date) : (event.recursLabel || "Recurring")}
                  </TableCell>
                  <TableCell>
                    <Badge
                      className={
                        event.isPublished
                          ? "bg-income/10 text-income"
                          : "bg-muted text-muted-foreground"
                      }
                    >
                      {event.isPublished ? "Published" : "Draft"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{ticketsSold}</TableCell>
                  <TableCell className="tabular font-semibold text-foreground">{fmtAUD(revenue)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {canViewPeople(session.user.role) && (
                        <Button asChild variant="link" size="xs">
                          <Link href={`/events/${event.id}/registrations`}>Registrations</Link>
                        </Button>
                      )}
                      {canViewFundraiserTotals(session.user.role) && (
                        <Button asChild variant="link" size="xs">
                          <Link href={`/events/${event.id}/fundraiser`}>Fundraiser</Link>
                        </Button>
                      )}
                      {canEdit(session.user.role) && (
                        <Button asChild variant="link" size="xs" className="text-muted-foreground">
                          <Link href={`/events/${event.id}/edit`}>Edit</Link>
                        </Button>
                      )}
                      {isAdmin(session.user.role) && (
                        <DeleteEventButton
                          action={deleteEvent.bind(null, event.id)}
                          size="xs"
                          confirmMessage="Delete this event?"
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
      )}
    </div>
  )
}
