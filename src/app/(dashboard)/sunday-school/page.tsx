import Link from "next/link"
import { redirect } from "next/navigation"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canBrowseSundaySchool, canEdit, canManageSundaySchool, isAdmin } from "@/lib/roleGuard"
import { LockedYearNotice, LockYearButton } from "@/components/sunday-school/LockedYearNotice"
import { currentSchoolYear, isRolloverSource, parseSchoolYear } from "@/lib/sundaySchool"
import { lockedYears } from "@/lib/sundaySchoolYearLock"
import { MIN_YEAR, MAX_YEAR } from "@/lib/validation"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { RolloverButton } from "@/components/sunday-school/RolloverButton"
import { RestoreClassButton, UndoRolloverButton } from "@/components/sunday-school/RestoreButtons"
import { loadRolloverPreview } from "@/lib/sundaySchoolRolloverPreview"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { EmptyState } from "@/components/shared/EmptyState"
import { GraduationCap } from "lucide-react"
import { isFeatureOn } from "@/lib/featureFlags"

type Props = { searchParams: Promise<{ year?: string; rolled?: string; imported?: string }> }

/** Exact shape of rolloverYear's success message — anything else in `?rolled=` is ignored. */
const ROLLED = /^Created \d+ classes for \d{4}; moved \d+ child(?:ren)?; \d+ need placing by hand$/

/** Exact shape of commitEnrolmentImport's success message. */
const IMPORTED = /^Enrolled \d+, moved \d+, unchanged \d+$/

/**
 * The roll-over summary passed by RolloverButton, or null when absent or not
 * the expected shape (so a crafted link can't show arbitrary text).
 */
function rolledSummary(raw: string | undefined): string | null {
  return raw && ROLLED.test(raw) ? raw : null
}

/** Sunday School classes for one school year, grouped by location. canBrowseSundaySchool to view; canManageSundaySchool sees controls. */
export default async function SundaySchoolPage(props: Readonly<Props>) {
  const session = await auth()
  if (!session?.user) redirect("/login")
  if (!canBrowseSundaySchool(session.user.role)) redirect("/")
  const sp = await props.searchParams
  const year = parseSchoolYear(sp.year)
  const locked = (await lockedYears([year])).has(year)
  // A rolled-over year is closed: no new classes or second rollover.
  const editor = canManageSundaySchool(session.user.role) && !locked
  const rolled = rolledSummary(sp.rolled)
  // Parent registrations: link + pending count for editors, only while that feature is on.
  const regsOn = canEdit(session.user.role) && (await isFeatureOn("sundaySchoolRegistration"))
  const pendingRegs = regsOn ? await prisma.sundaySchoolRegistration.count({ where: { status: "PENDING" } }) : 0
  const imported = sp.imported && IMPORTED.test(sp.imported) ? sp.imported : null

  const classes = await prisma.sundaySchoolClass.findMany({
    where: { year, archivedAt: null },
    orderBy: [{ location: "asc" }, { level: "asc" }, { name: "asc" }],
    select: {
      id: true, name: true, level: true, location: true,
      teachers: { where: { person: { archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } } }, select: { person: { select: { firstName: true, lastName: true } } } },
      _count: { select: { enrolments: { where: { person: { archivedAt: null } } } } },
    },
  })
  // Rollover is one-time: only offered while next year has no classes at all
  // (archived included), matching rolloverYear's guard.
  const canRollover = editor && classes.length > 0 && year < MAX_YEAR && isRolloverSource(year)
    && (await prisma.sundaySchoolClass.count({ where: { year: year + 1 } })) === 0
  const rolloverPreview = canRollover ? await loadRolloverPreview(year) : null
  // Archived classes can be restored while the year is open (restoreClass refuses a locked year).
  const archived = editor
    ? await prisma.sundaySchoolClass.findMany({
      where: { year, archivedAt: { not: null } },
      orderBy: [{ location: "asc" }, { level: "asc" }, { name: "asc" }],
      select: { id: true, name: true, location: true },
    })
    : []
  // Undo is offered to an admin on the year a rollover created (a SS_ROLLOVER audit row from the
  // previous year, classes of any state in this year), while the source year is still locked.
  const canUndoRollover = isAdmin(session.user.role) && !locked && year > MIN_YEAR && isRolloverSource(year - 1)
    && (await lockedYears([year - 1])).has(year - 1)
    && (await prisma.sundaySchoolClass.count({ where: { year } })) > 0
    && (await prisma.auditLog.count({ where: { action: "SS_ROLLOVER", resourceType: "SundaySchoolClass", metadata: { path: ["fromYear"], equals: year - 1 } } })) > 0

  const groups = new Map<string, typeof classes>()
  for (const c of classes) groups.set(c.location, [...(groups.get(c.location) ?? []), c])
  const showHeadings = groups.size > 1

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-semibold text-foreground">Sunday School</h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {regsOn && (
            <Link href="/sunday-school/registrations" className="text-sm text-muted-foreground underline hover:text-foreground min-h-11 inline-flex items-center sm:min-h-0">
              Registrations{pendingRegs > 0 ? ` (${pendingRegs})` : ""}
            </Link>
          )}
          <Link href={`/sunday-school/progress?year=${year}`} className="text-sm text-muted-foreground underline hover:text-foreground min-h-11 inline-flex items-center sm:min-h-0">
            {year} progress
          </Link>
          <nav aria-label="School year" className="flex items-center gap-3 text-sm">
            {year > MIN_YEAR && (
              <Link href={`/sunday-school?year=${year - 1}`} className="text-muted-foreground underline hover:text-foreground min-h-11 inline-flex items-center sm:min-h-0">
                ← {year - 1}
              </Link>
            )}
            <span className="font-medium text-foreground" aria-current="page">{year}</span>
            {year < MAX_YEAR && (
              <Link href={`/sunday-school?year=${year + 1}`} className="text-muted-foreground underline hover:text-foreground min-h-11 inline-flex items-center sm:min-h-0">
                {year + 1} →
              </Link>
            )}
          </nav>
        </div>
      </div>

      {rolled && <FormFeedback state={{ success: rolled }} />}
      {imported && <FormFeedback state={{ success: `Import done: ${imported}` }} />}

      {locked && (
        <div className="space-y-2">
          <LockedYearNotice year={year} canUnlock={isAdmin(session.user.role)} />
          <p className="text-sm text-muted-foreground">
            {year} is locked — its classes, teachers, enrolments and rolls can&apos;t be changed until an admin unlocks it.
          </p>
        </div>
      )}

      {editor && classes.length > 0 && (
        <div className="flex flex-wrap items-start gap-3">
          <Button asChild>
            <Link href={`/sunday-school/new?year=${year}`}>New class</Link>
          </Button>
          {classes.length > 0 && (
            <Button variant="outline" asChild className="min-h-11 sm:min-h-0">
              <Link href={`/sunday-school/import?year=${year}`}>Import enrolments (CSV)</Link>
            </Button>
          )}
          {rolloverPreview && <RolloverButton fromYear={year} preview={rolloverPreview} />}
          {/* Admin re-lock of an open past year (editor is already false when locked). */}
          {isAdmin(session.user.role) && classes.length > 0 && year < currentSchoolYear() && (
            <LockYearButton year={year} />
          )}
        </div>
      )}

      {canUndoRollover && <UndoRolloverButton fromYear={year - 1} />}

      {classes.length === 0 ? (
        <EmptyState
          icon={GraduationCap}
          headingLevel={3}
          title={`No classes for ${year} yet`}
          description="Sunday School classes for this school year will be listed here."
          actions={editor ? [{ label: "New class", href: `/sunday-school/new?year=${year}` }] : []}
        />
      ) : (
        [...groups.entries()].map(([location, rows]) => (
          <section key={`loc:${location}`} className="space-y-2">
            {showHeadings && (
              <h3 className="text-sm font-semibold text-muted-foreground">{location || "No location"}</h3>
            )}
            <div className="grid gap-3 md:grid-cols-2">
              {rows.map((c) => {
                const teachers = c.teachers.map((t) => `${t.person.firstName} ${t.person.lastName}`).join(", ")
                const n = c._count.enrolments
                return (
                  <Link key={c.id} href={`/sunday-school/${c.id}`} className="block rounded-xl focus-visible:outline-2 focus-visible:outline-ring">
                    <Card className="h-full transition-colors hover:bg-muted/50">
                      <CardContent className="space-y-1">
                        <p className="font-medium text-foreground">{c.name}</p>
                        <p className="text-sm text-muted-foreground">Level {c.level} · {n} {n === 1 ? "child" : "children"}</p>
                        <p className="text-sm text-muted-foreground">{teachers ? `Teachers: ${teachers}` : "No teacher yet"}</p>
                      </CardContent>
                    </Card>
                  </Link>
                )
              })}
            </div>
          </section>
        ))
      )}

      {archived.length > 0 && (
        <section className="space-y-2" aria-label="Archived classes">
          <h3 className="text-sm font-semibold text-muted-foreground">Archived classes</h3>
          <ul className="space-y-2">
            {archived.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3">
                <span className="text-sm text-foreground">{c.name}{c.location ? ` · ${c.location}` : ""}</span>
                <RestoreClassButton classId={c.id} name={c.name} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
