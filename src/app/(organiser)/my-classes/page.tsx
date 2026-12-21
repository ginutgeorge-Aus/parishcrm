import Link from "next/link"
import { PageHeader } from "@/components/shared/PageHeader"
import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { prisma } from "@/lib/prisma"
import { canEdit, canEditOrOrganise, isTeacher } from "@/lib/roleGuard"
import { EmptyState } from "@/components/shared/EmptyState"
import { GraduationCap } from "lucide-react"

/** The Sunday School classes this login is assigned to take the roll for. */
export default async function MyClassesPage() {
  const session = await auth()
  if (!session?.user) redirect("/login")
  // Same role gate as the (organiser) layout, which does not rerun on client navigation.
  if (!canEditOrOrganise(session.user.role) && !isTeacher(session.user.role)) redirect("/")

  const links = await prisma.sundaySchoolRollMarker.findMany({
    where: { userId: actorId(session), class: { archivedAt: null } },
    select: { class: { select: { id: true, name: true, year: true, location: true } } },
    orderBy: { class: { name: "asc" } },
  })
  const classes = links.map((l) => l.class)

  return (
    <div>
      <PageHeader className="mb-6" title="My Classes" />
      {classes.length === 0 ? (
        <EmptyState icon={GraduationCap} headingLevel={2} title="No classes assigned to you" description="An administrator will add you to the classes you teach." />
      ) : (
        <ul className="space-y-3">
          {classes.map((c) => (
            <li key={c.id} className="flex items-stretch gap-2">
              <Link
                href={`/my-classes/${c.id}/roll`}
                className="flex min-w-0 flex-1 items-center justify-between rounded-lg border bg-card p-4 transition-colors duration-200 hover:bg-accent"
              >
                <div>
                  <p className="font-medium text-foreground">{c.name}</p>
                  <p className="text-sm text-muted-foreground">{[c.location, String(c.year)].filter(Boolean).join(" · ")}</p>
                </div>
                <span className="text-sm text-muted-foreground">Take roll →</span>
              </Link>
              <Link
                href={`/my-classes/${c.id}/exams`}
                className="flex items-center rounded-lg border bg-card px-4 text-sm text-muted-foreground transition-colors duration-200 hover:bg-accent"
              >
                Exams
              </Link>
              <Link
                href={`/my-classes/${c.id}/message`}
                className="flex items-center rounded-lg border bg-card px-4 text-sm text-muted-foreground transition-colors duration-200 hover:bg-accent"
              >
                Email parents
              </Link>
            </li>
          ))}
        </ul>
      )}
      {canEdit(session.user.role) && (
        <p className="mt-6 text-xs text-muted-foreground">
          You are viewing this as an editor. Volunteers see only classes assigned to them.
        </p>
      )}
    </div>
  )
}
