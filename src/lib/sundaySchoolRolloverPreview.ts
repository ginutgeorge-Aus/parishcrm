import { prisma } from "@/lib/prisma"
import { planRollover } from "@/lib/sundaySchool"

/** What rolloverYear would do for a source year, without writing anything. */
export type RolloverPreview = { classes: number; teachers: number; moved: number; needPlacing: number }

/**
 * Dry run of rolloverYear: reads the same live classes, teachers and children and runs the same
 * planRollover, so the counts match what a rollover would create. Read-only and unlocked, so it is
 * indicative; the real rollover re-reads under its own locks.
 * @param fromYear the source school year
 */
export async function loadRolloverPreview(fromYear: number): Promise<RolloverPreview> {
  const source = await prisma.sundaySchoolClass.findMany({
    where: { year: fromYear, archivedAt: null },
    select: {
      id: true, name: true, level: true, location: true,
      teachers: { where: { person: { archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } } }, select: { personId: true } },
      enrolments: { where: { person: { archivedAt: null } }, select: { personId: true } },
    },
  })
  const plan = planRollover(source.map((c) => ({
    id: c.id, name: c.name, level: c.level, location: c.location,
    teacherPersonIds: c.teachers.map((t) => t.personId),
    childPersonIds: c.enrolments.map((e) => e.personId),
  })))
  return {
    classes: plan.classes.length,
    teachers: plan.classes.reduce((n, c) => n + c.teacherPersonIds.length, 0),
    moved: plan.placements.length,
    needPlacing: plan.unplaced.length,
  }
}
