import Link from "next/link"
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

// Rows per list per page load; Previous/Next links page through the rest.
const PAGE_CAP = 50

type Props = { searchParams?: Promise<{ page?: string; apage?: string }> }

/** 1-based page number from a query value; anything else reads as page 1. */
function pageNumber(v: string | string[] | undefined): number {
  const raw = Array.isArray(v) ? v[0] : v
  return raw && /^\d{1,4}$/.test(raw) && Number(raw) >= 1 ? Number(raw) : 1
}

/** Previous/Next links for one list; `param` is the query parameter that holds its page, `other` keeps the other list's page. */
function PageNav({ label, param, page, hasMore, other }: Readonly<{ label: string; param: "page" | "apage"; page: number; hasMore: boolean; other: { key: "page" | "apage"; page: number } }>) {
  const href = (n: number) => {
    const qs = new URLSearchParams()
    if (n > 1) qs.set(param, String(n))
    if (other.page > 1) qs.set(other.key, String(other.page))
    const q = qs.toString()
    return q ? `?${q}` : "?"
  }
  if (page === 1 && !hasMore) return null
  return (
    <nav aria-label={`${label} pages`} className="flex items-center gap-3 text-sm">
      <span className="text-muted-foreground">{label}: page {page}</span>
      {page > 1 && <Link href={href(page - 1)} className="underline">Previous {PAGE_CAP}</Link>}
      {hasMore && <Link href={href(page + 1)} className="underline">Next {PAGE_CAP}</Link>}
    </nav>
  )
}

/** Pending parent registrations for Sunday School. ADMIN, PASTOR and OFFICE_ADMIN only: shows parent contact details and creates families on approval. Children's health notes show to ADMIN and PASTOR only (they land in pastoral notes); OFFICE_ADMIN sees that notes exist. */
export default async function SundaySchoolRegistrationsPage({ searchParams }: Readonly<Props> = {}) {
  const session = await auth()
  if (!session?.user) redirect("/login")
  if (!canEdit(session.user.role)) redirect("/")

  const q = (await searchParams) ?? {}
  const page = pageNumber(q.page)
  const apage = pageNumber(q.apage)
  const showHealth = canSeePastoralNotes(session.user.role)
  const year = currentSchoolYear()
  const [regs, classes, locked, awaiting] = await Promise.all([
    prisma.sundaySchoolRegistration.findMany({
      where: { status: "PENDING", anonymizedAt: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: (page - 1) * PAGE_CAP,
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
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: (apage - 1) * PAGE_CAP,
      take: PAGE_CAP + 1,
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
        address: p.address ?? null,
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
  const awaitingMore = awaiting.length > PAGE_CAP
  // Read audit: ids and counts only, no names or values.
  await logAudit(actorId(session), "SS_REGISTRATIONS_VIEWED", "SundaySchoolRegistration", undefined, {
    rowCount: rows.length,
    childCount: rows.reduce((n, r) => n + (r.unreadable ? 0 : r.children.length), 0),
    truncated,
    page,
  })

  return (
    <div className="space-y-4">
      <PageHeader
        title="Sunday School registrations"
        description={`Requests from parents. Nothing is created until you approve. Classes shown are for ${year}.`}
      />
      {(truncated || page > 1) && rows.length > 0 && (
        <p role="status" className="rounded-md border bg-muted px-3 py-2 text-sm">
          Showing pending requests {(page - 1) * PAGE_CAP + 1} to {(page - 1) * PAGE_CAP + rows.length}, oldest first.
          {truncated ? " More are waiting: use Next below, or review these and the rest will appear." : ""}
        </p>
      )}
      {rows.length === 0 && page > 1 ? (
        <EmptyState icon={ClipboardList} title="No pending requests on this page" description="Use Previous to go back to earlier requests." />
      ) : rows.length === 0 ? (
        <EmptyState icon={ClipboardList} title="No pending registrations" description="New parent requests will appear here." />
      ) : (
        rows.map((r) => <RegistrationReview key={r.id} reg={r} classes={yearLocked ? [] : classes} yearLocked={yearLocked} year={year} />)
      )}
      <PageNav label="Pending requests" param="page" page={page} hasMore={truncated} other={{ key: "apage", page: apage }} />
      {awaiting.length === 0 && apage > 1 && (
        <EmptyState icon={ClipboardList} title="No awaiting bank transfers on this page" description="Use Previous to go back to earlier transfers." />
      )}
      <AwaitingBankTransfer rows={awaiting.slice(0, PAGE_CAP).map((a) => ({ id: a.id, parentName: a.parentName, feeCents: a.feeCents, submitted: sydneyTodayYMD(a.createdAt) }))} />
      <PageNav label="Awaiting bank transfer" param="apage" page={apage} hasMore={awaitingMore} other={{ key: "page", page }} />
    </div>
  )
}
