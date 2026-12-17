import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canEdit, canSeePastoralNotes } from "@/lib/roleGuard"
import { actorId } from "@/lib/actor"
import { logAudit } from "@/lib/audit"
import { sydneyTodayYMD } from "@/lib/dates"
import { PageHeader } from "@/components/shared/PageHeader"
import { currentSchoolYear } from "@/lib/sundaySchool"
import { lockedYears } from "@/lib/sundaySchoolYearLock"
import { readRegistrationPayload } from "@/lib/sundaySchoolRegistration"
import { findRegistrationMatches } from "@/lib/actions/sundaySchoolRegistration"
import { EmptyState } from "@/components/shared/EmptyState"
import { ClipboardList } from "lucide-react"
import { RegistrationReview } from "./RegistrationReview"
import { AwaitingBankTransfer } from "./AwaitingBankTransfer"

// Queue size cap per page load; a notice shows when more are waiting.
const PAGE_CAP = 50

/** Pending parent registrations for Sunday School. ADMIN, PASTOR and OFFICE_ADMIN only: shows parent contact details and creates families on approval. Children's health notes show to ADMIN and PASTOR only (they land in pastoral notes); OFFICE_ADMIN sees that notes exist. */
export default async function SundaySchoolRegistrationsPage() {
  const session = await auth()
  if (!session?.user) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const showHealth = canSeePastoralNotes(session.user.role)
  const year = currentSchoolYear()
  const [regs, classes, locked, awaiting] = await Promise.all([
    prisma.sundaySchoolRegistration.findMany({
      where: { status: "PENDING", anonymizedAt: null },
      orderBy: { createdAt: "asc" },
      take: PAGE_CAP + 1,
      select: { id: true, payload: true, createdAt: true, paymentMethod: true, paymentStatus: true, feeCents: true },
    }),
    prisma.sundaySchoolClass.findMany({
      where: { year, archivedAt: null },
      orderBy: [{ location: "asc" }, { level: "asc" }, { name: "asc" }],
      select: { id: true, name: true, location: true },
    }),
    lockedYears([year]),
    // Approved requests leave the queue but may still owe a bank transfer: keep them reachable for "Mark paid".
    prisma.sundaySchoolRegistration.findMany({
      where: { status: "APPROVED", paymentMethod: "BANK_TRANSFER", paymentStatus: "UNPAID", anonymizedAt: null },
      orderBy: { createdAt: "asc" },
      take: PAGE_CAP,
      select: { id: true, parentName: true, feeCents: true, createdAt: true },
    }),
  ])
  // A rollover can close the current year before the calendar changes; approval then refuses every placement.
  const yearLocked = locked.has(year)

  const truncated = regs.length > PAGE_CAP
  const shown = regs.slice(0, PAGE_CAP)
  const items = await Promise.all(
    shown.map(async (r) => {
      const submitted = sydneyTodayYMD(r.createdAt)
      let p: ReturnType<typeof readRegistrationPayload>
      try {
        p = readRegistrationPayload(r.payload as string)
      } catch {
        // Keep it visible so staff can reject it: a silent skip would leave an unrejectable row and a falsely empty queue.
        return { id: r.id, submitted, unreadable: true as const }
      }
      return {
        unreadable: false as const,
        id: r.id,
        submitted,
        payment: { method: r.paymentMethod, status: r.paymentStatus, feeCents: r.feeCents },
        // Father, then mother. A registration stored before two parents were collected has one entry.
        parents: p.parents.map((x) => ({ name: `${x.firstName} ${x.lastName}`, email: x.email, mobile: x.mobile })),
        emergency: p.emergencyContact,
        photoConsent: p.photoConsent,
        notes: p.notes,
        children: p.children.map((c) => ({
          name: `${c.firstName} ${c.lastName}`, dateOfBirth: c.dateOfBirth, grade: c.grade,
          medicalNotes: showHealth ? c.medicalNotes : null,
          medicalWithheld: !showHealth && !!c.medicalNotes,
        })),
        // A failed lookup must not hide a readable registration, nor look like "no matches": null makes the
        // review block approval until a reload, so staff cannot create a duplicate family unknowingly.
        matches: await findRegistrationMatches(r.id).catch(() => null),
      }
    }),
  )
  const rows = items
  // Read audit: ids and counts only, no names or values.
  await logAudit(actorId(session), "SS_REGISTRATIONS_VIEWED", "SundaySchoolRegistration", undefined, {
    rowCount: rows.length,
    childCount: rows.reduce((n, r) => n + (r.unreadable ? 0 : r.children.length), 0),
    truncated,
  })

  return (
    <div className="space-y-4">
      <PageHeader
        title="Sunday School registrations"
        description={`Requests from parents. Nothing is created until you approve. Classes shown are for ${year}.`}
      />
      {truncated && (
        <p role="status" className="rounded-md border bg-muted px-3 py-2 text-sm">
          Showing the oldest {PAGE_CAP} pending requests. Review these and the rest will appear.
        </p>
      )}
      {rows.length === 0 ? (
        <EmptyState icon={ClipboardList} title="No pending registrations" description="New parent requests will appear here." />
      ) : (
        rows.map((r) => <RegistrationReview key={r.id} reg={r} classes={yearLocked ? [] : classes} yearLocked={yearLocked} year={year} />)
      )}
      <AwaitingBankTransfer rows={awaiting.map((a) => ({ id: a.id, parentName: a.parentName, feeCents: a.feeCents, submitted: sydneyTodayYMD(a.createdAt) }))} />
    </div>
  )
}
