import Link from "next/link"
import { PageHeader } from "@/components/shared/PageHeader"
import { auth } from "@/auth"
import { redirect } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { canEdit, canEditOrOrganise } from "@/lib/roleGuard"
import { formatSydneyDate } from "@/lib/dates"
import { eventsOffFallback } from "./eventsOffFallback"
import { EmptyState } from "@/components/shared/EmptyState"
import { CalendarDays } from "lucide-react"

export default async function MyEventsPage() {
  const session = await auth()
  if (!session) redirect("/login")
  // Same role gate as the (organiser) layout, which does not rerun on client navigation.
  if (!canEditOrOrganise(session.user.role)) redirect("/")
  // The layout's own check doesn't rerun on client navigation back here.
  const fallback = await eventsOffFallback()
  if (fallback) return fallback
  const userId = Number.parseInt(session.user.id, 10)

  // Editors see nothing special here (they use the main dashboard); organisers
  // see exactly their assigned events.
  const links = await prisma.eventManager.findMany({
    where: { userId },
    select: { event: { select: { id: true, title: true, date: true, recursLabel: true, _count: { select: { registrations: true } } } } },
    orderBy: { event: { date: "desc" } },
  })
  const events = links.map((l) => l.event)

  return (
    <div>
      <PageHeader className="mb-6" title="My Events" />
      {events.length === 0 ? (
        <EmptyState icon={CalendarDays} headingLevel={2} title="No events assigned to you" description="An administrator will add you to the events you organise." />
      ) : (
        <ul className="space-y-3">
          {events.map((e) => (
            <li key={e.id} className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
              <Link
                href={`/my-events/${e.id}/registrations`}
                className="flex flex-1 items-center justify-between rounded-lg border bg-card p-4 transition-colors duration-200 hover:bg-accent"
              >
                <div>
                  <p className="font-medium text-foreground">{e.title}</p>
                  <p className="text-sm text-muted-foreground">
                    {e.date ? formatSydneyDate(e.date) : e.recursLabel || "Recurring"}
                  </p>
                </div>
                <span className="text-sm text-muted-foreground">{e._count.registrations} registrations</span>
              </Link>
              <Link
                href={`/my-events/${e.id}/check-in`}
                className="flex items-center justify-center rounded-lg border bg-card px-4 py-2 text-sm text-muted-foreground transition-colors duration-200 hover:bg-accent sm:py-0"
              >
                Check-in
              </Link>
              <Link
                href={`/my-events/${e.id}/edit`}
                className="flex items-center justify-center rounded-lg border bg-card px-4 py-2 text-sm text-muted-foreground transition-colors duration-200 hover:bg-accent sm:py-0"
              >
                Edit details
              </Link>
            </li>
          ))}
        </ul>
      )}
      {canEdit(session.user.role) && (
        <p className="mt-6 text-xs text-muted-foreground">
          You are viewing this as an editor. Organisers see only events assigned to them.
        </p>
      )}
    </div>
  )
}
