import { redirect } from "next/navigation"
import { PageHeader } from "@/components/shared/PageHeader"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { PERSON_PICKER_CAP } from "@/lib/constants"
import { isAdmin } from "@/lib/roleGuard"
import { ImportClient } from "@/components/petty-cash/ImportClient"

export default async function PettyCashImportPage() {
  const session = await auth()
  if (!isAdmin(session?.user?.role)) redirect("/accounting/petty-cash")
  const people = await prisma.person.findMany({
    where: { archivedAt: null },
    select: { id: true, firstName: true, lastName: true },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    take: PERSON_PICKER_CAP,
  })
  const custodians = people.map((p) => ({ id: p.id, name: `${p.firstName} ${p.lastName}` }))
  return (
    <div>
      <PageHeader className="mb-4" title="Import petty cash (CSV)" />
      <ImportClient custodians={custodians} />
    </div>
  )
}
