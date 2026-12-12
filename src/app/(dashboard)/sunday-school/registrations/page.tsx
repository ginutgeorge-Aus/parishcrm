import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canEdit } from "@/lib/roleGuard"
import { currentSchoolYear } from "@/lib/sundaySchool"
import { readRegistrationPayload } from "@/lib/sundaySchoolRegistration"
import { findRegistrationMatches } from "@/lib/actions/sundaySchoolRegistration"
import { EmptyState } from "@/components/shared/EmptyState"
import { ClipboardList } from "lucide-react"
import { RegistrationReview } from "./RegistrationReview"

/** Pending parent registrations for Sunday School. ADMIN, PASTOR and OFFICE_ADMIN only: shows parent contact details and children's health notes, and approval creates families. */
export default async function SundaySchoolRegistrationsPage() {
  const session = await auth()
  if (!session?.user) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const year = currentSchoolYear()
  const [regs, classes] = await Promise.all([
    prisma.sundaySchoolRegistration.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: { id: true, payload: true, createdAt: true },
    }),
    prisma.sundaySchoolClass.findMany({
      where: { year, archivedAt: null },
      orderBy: [{ location: "asc" }, { level: "asc" }, { name: "asc" }],
      select: { id: true, name: true, location: true },
    }),
  ])

  const items = await Promise.all(
    regs.map(async (r) => {
      try {
        const p = readRegistrationPayload(r.payload as string)
        return {
          id: r.id,
          submitted: r.createdAt.toISOString().slice(0, 10),
          parent: { name: `${p.parent.firstName} ${p.parent.lastName}`, email: p.parent.email, mobile: p.parent.mobile },
          emergency: p.emergencyContact,
          photoConsent: p.photoConsent,
          notes: p.notes,
          children: p.children.map((c) => ({
            name: `${c.firstName} ${c.lastName}`, dateOfBirth: c.dateOfBirth, grade: c.grade, medicalNotes: c.medicalNotes,
          })),
          matches: await findRegistrationMatches(r.id),
        }
      } catch {
        // A row that fails to decrypt/validate is skipped, not allowed to blank the whole queue.
        return null
      }
    }),
  )
  const rows = items.filter((x) => x !== null)

  return (
    <div className="space-y-4">
      <h2 className="text-2xl font-semibold text-foreground">Sunday School registrations</h2>
      <p className="text-sm text-muted-foreground">
        Requests from parents. Nothing is created until you approve. Classes shown are for {year}.
      </p>
      {rows.length === 0 ? (
        <EmptyState icon={ClipboardList} title="No pending registrations" description="New parent requests will appear here." />
      ) : (
        rows.map((r) => <RegistrationReview key={r.id} reg={r} classes={classes} />)
      )}
    </div>
  )
}
