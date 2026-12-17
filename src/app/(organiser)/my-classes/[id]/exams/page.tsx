import { notFound, redirect } from "next/navigation"
import { auth } from "@/auth"
import { actorId } from "@/lib/actor"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { canManageSundaySchool } from "@/lib/roleGuard"
import { parseRouteId } from "@/lib/validation"
import { renderExamList } from "@/components/sunday-school/examView"

/** Teacher exam list: only classes this login may mark (canMarkRoll); others 404. */
export default async function OrganiserExamsPage(props: Readonly<{ params: Promise<{ id: string }> }>) {
  const session = await auth()
  if (!session?.user) redirect("/login")
  const id = parseRouteId((await props.params).id)
  if (id === null) notFound()
  // IDOR gate: an unassigned class is indistinguishable from a missing one.
  if (!(await canMarkRoll(actorId(session), id, session.user.role))) notFound()
  return renderExamList({ classId: id, canMark: true, canArchive: canManageSundaySchool(session.user.role), hrefBase: `/my-classes/${id}/exams`, backHref: "/my-classes", backLabel: "My classes" })
}
