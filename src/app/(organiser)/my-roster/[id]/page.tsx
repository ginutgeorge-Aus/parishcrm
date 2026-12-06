import Link from "next/link"
import { PageHeader } from "@/components/shared/PageHeader"
import { notFound } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { requireOrganiserUserId, ledRoleWhere } from "@/lib/organiserSession"
import { ServiceWhen } from "@/components/organiser/ServiceWhen"
import { parseRouteId } from "@/lib/validation"
import { SlotCard } from "@/components/roster/SlotCard"

type Props = { params: Promise<{ id: string }> }

/**
 * One service as a group leader sees it: only the slots for roles in live
 * groups they lead (GroupLeaderAccess), with assign/remove. A service with none
 * of their roles is a 404, so the page never reveals other groups' rosters. The
 * assign and remove actions re-check the same access (canEditRosterRole).
 */
export default async function MyRosterServicePage(props: Readonly<Props>) {
  const userId = await requireOrganiserUserId()
  const id = parseRouteId((await props.params).id)
  if (id === null) notFound()

  const service = await prisma.rosterService.findUnique({
    where: { id },
    select: {
      id: true, title: true, startsAt: true, endsAt: true, location: true,
      slots: {
        where: { role: ledRoleWhere(userId) },
        orderBy: { role: { name: "asc" } },
        select: {
          id: true, needed: true,
          role: { select: { name: true } },
          assignments: {
            orderBy: { createdAt: "asc" },
            select: { id: true, status: true, person: { select: { firstName: true, lastName: true } } },
          },
        },
      },
    },
  })
  if (!service || service.slots.length === 0) notFound()

  return (
    <div className="max-w-3xl space-y-4">
      <p className="text-sm"><Link href="/my-roster" className="text-muted-foreground underline hover:text-foreground">← My Roster</Link></p>
      <PageHeader
        title={service.title}
        meta={<ServiceWhen startsAt={service.startsAt} endsAt={service.endsAt} location={service.location} />}
      />
      <div className="grid gap-3 md:grid-cols-2">
        {service.slots.map((sl) => (
          <SlotCard key={sl.id} slot={sl} canRemoveDeclined={false} />
        ))}
      </div>
    </div>
  )
}
