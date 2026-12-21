import Link from "next/link"
import { notFound, redirect } from "next/navigation"
import { sydneyTodayYMD } from "@/lib/dates"
import { prisma } from "@/lib/prisma"
import { loadRoll } from "@/lib/sundaySchoolRoll"
import { lockedYears } from "@/lib/sundaySchoolYearLock"
import { parseRollDate } from "@/lib/sundaySchoolRollView"
import { Badge } from "@/components/ui/badge"
import { BadgeScanner } from "@/components/sunday-school/BadgeScanner"
import { RollList } from "@/components/sunday-school/RollList"

/**
 * Server-rendered body shared by the staff (`/sunday-school/[id]/roll`) and organiser
 * (`/my-classes/[id]/roll`) roll pages. Callers gate access and decide
 * `canMark`; this validates `?date=`, loads the roll and renders it.
 * `underTopBar` is true on the staff page, which sits under the sticky top bar. A past
 * year's class with no date opens on its last day instead of erroring.
 * `messageHref` (the class's parent-email page) adds an "Email parents of absent
 * students" link when this login may mark and the roll has absentees.
 */
export async function renderRollView({
  classId, rawDate, canMark, hrefBase, backHref, backLabel, underTopBar = false, messageHref,
}: Readonly<{ classId: number; rawDate: string | undefined; canMark: boolean; hrefBase: string; backHref: string; backLabel: string; underTopBar?: boolean; messageHref?: string }>) {
  const cls = await prisma.sundaySchoolClass.findUnique({ where: { id: classId }, select: { year: true, name: true } })
  if (!cls) notFound()
  // A rolled-over year's roll is read-only (setAttendance refuses it too).
  const locked = (await lockedYears([cls.year])).has(cls.year)
  const today = sydneyTodayYMD()
  const parsed = parseRollDate(rawDate, cls.year, today)
  if (!parsed.ok && !rawDate?.trim() && cls.year < Number.parseInt(today.slice(0, 4), 10)) {
    redirect(`${hrefBase}?date=${cls.year}-12-31`)
  }
  const roll = parsed.ok ? await loadRoll(classId, parsed.ymd) : null
  if (parsed.ok && !roll) notFound()
  const canEmailAbsent = !!messageHref && canMark && !locked && !!roll && !roll.cls.archived && roll.rows.some((r) => r.status === "ABSENT" && r.enrolled)

  return (
    <div className="mx-auto max-w-2xl">
      <Link href={backHref} className="mb-1 inline-block text-xs text-muted-foreground hover:text-foreground">
        ← {backLabel}
      </Link>
      <h1 className="mb-4 flex items-center gap-2 text-2xl font-bold text-foreground">
        Roll · {cls.name}
        {roll?.cls.archived && <Badge variant="secondary">Archived</Badge>}
        {locked && <Badge variant="secondary">Locked</Badge>}
      </h1>
      {canEmailAbsent && parsed.ok && (
        <Link href={`${messageHref}?absent=${parsed.ymd}`} className="mb-3 inline-block text-sm text-primary hover:underline">
          Email parents of absent students
        </Link>
      )}
      {parsed.ok && roll && canMark && !roll.cls.archived && !locked && (
        <div className="mb-3"><BadgeScanner classId={classId} date={parsed.ymd} /></div>
      )}
      {parsed.ok && roll ? (
        <RollList
          classId={classId}
          date={parsed.ymd}
          today={today}
          rows={roll.rows}
          readOnly={roll.cls.archived || locked || !canMark}
          dateHrefBase={hrefBase}
          underTopBar={underTopBar}
        />
      ) : (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-destructive">{parsed.ok ? "Class not found" : parsed.error}</p>
          <Link href={hrefBase} className="text-sm text-primary hover:underline">Back to today&apos;s roll</Link>
        </div>
      )}
    </div>
  )
}
