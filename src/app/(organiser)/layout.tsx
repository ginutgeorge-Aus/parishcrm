import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { isEventOrganiser, isTeacher, canEdit } from "@/lib/roleGuard"
import { OrganiserHeader } from "@/components/organiser/OrganiserHeader"
import { SiteFooter } from "@/components/SiteFooter"
import { getChurchSettings } from "@/lib/churchSettings"
import { getEnabledFeatures } from "@/lib/featureFlags"
import { CLASSES_HOME, GROUPS_HOME, isGroupsOnlyLogin, organiserHome } from "@/lib/organiserHome"
import { prisma } from "@/lib/prisma"

/** How many events, class rolls and groups this login is assigned to. */
async function countAssignments(userId: number) {
  const [events, classes, groups] = await Promise.all([
    prisma.eventManager.count({ where: { userId } }),
    prisma.sundaySchoolRollMarker.count({ where: { userId, class: { archivedAt: null } } }),
    prisma.groupLeaderAccess.count({ where: { userId, group: { archivedAt: null } } }),
  ])
  return { events, classes, groups }
}

/**
 * EVENT_ORGANISER and TEACHER live here; editors (ADMIN/PASTOR/OFFICE_ADMIN)
 * are allowed through for support/testing. Everyone else is bounced. Middleware
 * already confines organisers to /my-events and teachers to /my-classes; this
 * is the belt-and-braces server gate so the surface never renders for the
 * wrong role. A TEACHER gets the Classes link only.
 */
export default async function OrganiserLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await auth()
  if (!session) redirect("/login")
  const role = session.user.role
  const teacher = isTeacher(role)
  if (!isEventOrganiser(role) && !teacher && !canEdit(role)) redirect("/")

  const [{ name: churchName }, features] = await Promise.all([getChurchSettings(), getEnabledFeatures()])

  // A login that only leads groups has no use for Events or Classes: hide both and use a neutral title (AUD-9-12).
  const userId = Number(session.user.id)
  const groupsOnly = isEventOrganiser(role) && isGroupsOnlyLogin(await countAssignments(userId))

  let home = organiserHome(features)
  if (teacher) home = CLASSES_HOME
  else if (groupsOnly) home = GROUPS_HOME

  return (
    <div className="flex min-h-[100dvh] flex-col">
      <OrganiserHeader
        showEvents={!teacher && !groupsOnly && features.has("events")}
        showClasses={!groupsOnly && features.has("sundaySchool")}
        showGroups={!teacher}
        showRoster={isEventOrganiser(role)}
        home={home}
      />
      <main className="min-w-0 flex-1 bg-muted p-4 md:p-8">{children}</main>
      <SiteFooter churchName={churchName} className="border-t bg-card px-8 py-3" />
    </div>
  )
}
