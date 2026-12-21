import { auth } from "@/auth"
import { PageHeader } from "@/components/shared/PageHeader"
import { redirect, notFound } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { canEdit } from "@/lib/roleGuard"
import Link from "next/link"
import { CheckInList } from "@/components/events/CheckInList"
import { parseRouteId } from "@/lib/validation"
import { owesPayment } from "@/lib/registrationPayment"

type Props = { params: Promise<{ id: string }> }

export default async function CheckInPage(props: Readonly<Props>) {
  const params = await props.params
  const session = await auth()
  if (!session) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const eventId = parseRouteId(params.id)
  if (eventId === null) notFound()

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      // CANCELLED registrations are not attending — exclude. select (not include)
      // so no email/phone PII reaches this view.
      registrations: {
        where: { paymentStatus: { not: "CANCELLED" } },
        select: {
          publicToken: true,
          paymentStatus: true,
          totalAmount: true,
          firstName: true,
          lastName: true,
          items: {
            select: {
              ticketType: { select: { name: true } },
              attendees: { select: { id: true, name: true, checkedInAt: true } },
            },
          },
        },
      },
    },
  })
  if (!event) notFound()

  const attendees = event.registrations.flatMap(r =>
    r.items.flatMap(it =>
      it.attendees.map(a => ({
        attendeeId: a.id,
        name: a.name,
        ticketName: it.ticketType.name,
        registrantName: `${r.firstName} ${r.lastName}`,
        ref: r.publicToken,
        checkedIn: a.checkedInAt !== null,
        unpaid: owesPayment(r),
      })),
    ),
  )

  return (
    <div className="p-6">
      <Link href={`/events/${eventId}/registrations`} className="text-xs text-muted-foreground hover:text-foreground mb-1 inline-block">
        ← Registrations
      </Link>
      <PageHeader className="mb-4" title={`Check-in · ${event.title}`} />
      <CheckInList eventId={eventId} attendees={attendees} />
    </div>
  )
}
