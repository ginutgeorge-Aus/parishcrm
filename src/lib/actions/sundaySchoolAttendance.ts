"use server"

// Sunday School roll (OSS-10): marking attendance and assigning roll markers.
// Marking = canMarkRoll (editors + HEADMASTER for any class, an assigned TEACHER
// or EVENT_ORGANISER for their classes); roll-marker assignment =
// canManageSundaySchool.

import { revalidatePath } from "next/cache"
import type { Session } from "next-auth"
import { requireRole } from "@/lib/requireRole"
import { actorId } from "@/lib/actor"
import { logAuditGuardedTx, runAuditedWrite } from "@/lib/auditGuard"
import { sydneyTodayYMD } from "@/lib/dates"
import { assertNotDemo } from "@/lib/demoMode"
import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { UserRole, type AttendanceStatus } from "@/lib/generated/prisma/enums"
import { canManageSundaySchool, canMarkSomeSundaySchool } from "@/lib/roleGuard"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { CLASS_GONE, lockEnrolled, withAuditedLiveClass } from "@/lib/sundaySchoolYearLock"
import { parseAttendanceStatus, parseRollDate } from "@/lib/sundaySchoolRollView"
import { ymdToUtcDate } from "@/lib/venueUsage"
import { isValidPgId } from "@/lib/validation"
import { verifyBadge } from "@/lib/sundaySchoolBadge"
import type { ActionResult, ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"
import { z } from "zod"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"

const ENTITY = "SundaySchoolClass"
const NOT_IN_CLASS = "Child is not in this class"
const KEEP_HISTORY = "This child has left the class, so their mark can be changed but not cleared"

type RollGuard = { error: string } | { actor: number; ymd: string }

/**
 * Shared guard for the two roll actions: demo block, feature check, signed in, valid id,
 * canMarkRoll, live class, and a real past-or-today date inside the class year.
 * Module-private ("use server" exports must be async actions).
 */
async function rollGuard(classId: number, ymd: string): Promise<RollGuard> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canMarkSomeSundaySchool)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  if (!isValidPgId(classId)) return { error: "Invalid class" }
  const actor = gate.actor
  if (!(await canMarkRoll(actor, classId, session.user.role))) return { error: "Unauthorized" }
  const cls = await prisma.sundaySchoolClass.findFirst({ where: { id: classId, archivedAt: null }, select: { year: true } })
  if (!cls) return { error: CLASS_GONE }
  // Blank would mean "today" on the page; an action must name its date.
  if (typeof ymd !== "string" || !ymd.trim()) return { error: "Invalid date" }
  const parsed = parseRollDate(ymd, cls.year, sydneyTodayYMD())
  if (!parsed.ok) return { error: parsed.error }
  return { actor, ymd: parsed.ymd }
}

/**
 * Get-or-create the (class, date) session inside the caller's transaction.
 * createMany + skipDuplicates is INSERT … ON CONFLICT DO NOTHING, so a
 * concurrent first mark never raises P2002 (which would abort the transaction).
 */
async function ensureSession(tx: Prisma.TransactionClient, classId: number, date: Date): Promise<number> {
  await tx.sundaySchoolSession.createMany({ data: [{ classId, date }], skipDuplicates: true })
  const s = await tx.sundaySchoolSession.findUniqueOrThrow({ where: { classId_date: { classId, date } }, select: { id: true } })
  return s.id
}

/** Refresh every page that shows this class's roll. */
function revalidateRoll(classId: number): void {
  revalidatePath(`/sunday-school/${classId}/roll`)
  revalidatePath(`/my-classes/${classId}/roll`)
  revalidatePath(`/sunday-school/${classId}`)
}

/**
 * Mark one child Present / Late / Absent for a class + date, or clear the mark
 * (`status` null). The child must be enrolled in this class now, or already
 * marked in this session (correcting history after a move; such a mark can be
 * changed but not cleared). canMarkRoll-gated.
 */
export async function setAttendance(
  classId: number,
  ymd: string,
  personId: number,
  status: AttendanceStatus | null,
): Promise<ActionResult> {
  const g = await rollGuard(classId, ymd)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  const next = parseAttendanceStatus(status)
  if (next === undefined) return { error: "Invalid status" }
  const date = ymdToUtcDate(g.ymd)

  try {
    const r = await withAuditedLiveClass("setAttendance", classId, async (tx) => {
      const enrolled = (await lockEnrolled(tx, classId, [personId])).length > 0
      const session = await tx.sundaySchoolSession.findUnique({ where: { classId_date: { classId, date } }, select: { id: true } })
      if (!enrolled) {
        // Correcting history for a child since moved out: the Person must still
        // be live (FOR SHARE, so an archive waits), and the existing mark is the
        // only link to this roll, so it can be changed but never cleared.
        // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
        const live = await tx.$queryRaw<{ id: number }[]>`
          SELECT id FROM "Person" WHERE id = ${personId} AND "archivedAt" IS NULL FOR SHARE`
        const prior = session && live.length > 0
          ? await tx.sundaySchoolAttendance.findUnique({ where: { sessionId_personId: { sessionId: session.id, personId } }, select: { id: true } })
          : null
        if (!prior) throw new Error(NOT_IN_CLASS)
        if (next === null) throw new Error(KEEP_HISTORY)
      }
      if (next === null) {
        // Don't create a session just to clear a mark.
        const prior = session ? await tx.sundaySchoolAttendance.findUnique({ where: { sessionId_personId: { sessionId: session.id, personId } }, select: { status: true } }) : null
        const cleared = session ? (await tx.sundaySchoolAttendance.deleteMany({ where: { sessionId: session.id, personId } })).count : 0
        // Nothing to clear: no change, no audit row.
        if (cleared > 0) await logAuditGuardedTx(tx, g.actor, "SS_ATTENDANCE_MARKED", ENTITY, classId, { date: g.ymd, personId, status: next, previousStatus: prior?.status ?? null })
        return
      }
      const sessionId = session?.id ?? (await ensureSession(tx, classId, date))
      const before = await tx.sundaySchoolAttendance.findUnique({ where: { sessionId_personId: { sessionId, personId } }, select: { status: true } })
      await tx.sundaySchoolAttendance.upsert({
        where: { sessionId_personId: { sessionId, personId } },
        create: { sessionId, personId, status: next, markedById: g.actor },
        update: { status: next, markedById: g.actor },
      })
      await logAuditGuardedTx(tx, g.actor, "SS_ATTENDANCE_MARKED", ENTITY, classId, { date: g.ymd, personId, status: next, previousStatus: before?.status ?? null })
    })
    if ("error" in r) return { error: r.error }
  } catch (e) {
    if (e instanceof Error && (e.message === NOT_IN_CLASS || e.message === KEEP_HISTORY)) return { error: e.message }
    throw e
  }
  revalidateRoll(classId)
}

/**
 * Mark every enrolled child with no mark yet as Present for a class + date,
 * skipping children who joined the class after that date (AUD-5-29).
 * Existing marks (incl. Absent/Late) are left alone. An empty class creates
 * no session. canMarkRoll-gated.
 */
export async function markUnmarkedPresent(classId: number, ymd: string): Promise<ActionResultWithSuccess> {
  const g = await rollGuard(classId, ymd)
  if ("error" in g) return { error: g.error }
  const date = ymdToUtcDate(g.ymd)

  const r = await withAuditedLiveClass("markUnmarkedPresent", classId, async (tx) => {
    // Only children who had joined by the roll date: a backdated bulk mark must not inflate later joiners' rate.
    const ids = await lockEnrolled(tx, classId, undefined, g.ymd)
    if (ids.length === 0) return 0
    const sessionId = await ensureSession(tx, classId, date)
    const { count } = await tx.sundaySchoolAttendance.createMany({
      data: ids.map((personId) => ({ sessionId, personId, status: "PRESENT" as const, markedById: g.actor })),
      skipDuplicates: true,
    })
    // Every enrolled child already marked: nothing written, no audit row.
    if (count > 0) await logAuditGuardedTx(tx, g.actor, "SS_ATTENDANCE_BULK_PRESENT", ENTITY, classId, { date: g.ymd, count })
    return count
  })
  if ("error" in r) return { error: r.error }
  revalidateRoll(classId)
  return { success: `Marked ${r.value} present` }
}

export type ScanResult = { error: string } | { name: string; outcome: "marked" | "already"; status: AttendanceStatus }

/**
 * Badge-scan check-in: verify the signed QR payload, require the child to be
 * enrolled in THIS class now, and mark them Present for the date (same guard,
 * year lock and audit as a manual mark). A child already Present or Late is
 * left as is ("already"): a scan never downgrades Late or rewrites a mark, even
 * against a concurrent write (the write is conditional). Absent or unmarked
 * becomes Present, as a manual re-mark would. canMarkRoll-gated.
 * @param classId the class being scanned into
 * @param ymd the roll date (YYYY-MM-DD)
 * @param payload raw decoded QR text
 */
export async function scanBadge(classId: number, ymd: string, payload: string): Promise<ScanResult> {
  return guardedAction({ guard: canMarkSomeSundaySchool, blockInDemo: true, feature: "sundaySchool", args: z.tuple([pgIdArg, z.string().max(10, "Must be 10 characters or fewer"), z.string().max(200, "Must be 200 characters or fewer")]) }, [classId, ymd, payload],
    async (_ctx, [cid, day, text]) => scanBadgeFor(cid, day, text))
}

/**
 * scanBadge body: per-class roll guard, signature check, then ONE transaction that
 * locks the enrolment, and writes only if the mark is still absent. The write is
 * conditional (INSERT ... ON CONFLICT DO NOTHING, or UPDATE ... WHERE status = ABSENT),
 * so a concurrent Late/Present from another teacher is never overwritten.
 * @param classId the class being scanned into
 * @param ymd the roll date (YYYY-MM-DD)
 * @param payload raw decoded QR text
 */
async function scanBadgeFor(classId: number, ymd: string, payload: string): Promise<ScanResult> {
  const g = await rollGuard(classId, ymd)
  if ("error" in g) return { error: g.error }
  const personId = verifyBadge(payload)
  if (personId === null) return { error: "Invalid badge" }
  const date = ymdToUtcDate(g.ymd)
  const r = await withAuditedLiveClass("scanBadge", classId, async (tx): Promise<ScanResult> => {
    if ((await lockEnrolled(tx, classId, [personId])).length === 0) return { error: "Not in this class" }
    const enrolment = await tx.sundaySchoolEnrolment.findFirst({
      where: { classId, personId, person: { archivedAt: null, role: "CHILD" } },
      select: { person: { select: { firstName: true, lastName: true } } },
    })
    if (!enrolment) return { error: "Not in this class" }
    const name = `${enrolment.person.firstName} ${enrolment.person.lastName}`.trim()
    const sessionId = await ensureSession(tx, classId, date)
    const where = { sessionId_personId: { sessionId, personId } }
    const current = async () => (await tx.sundaySchoolAttendance.findUnique({ where, select: { status: true } }))?.status ?? null
    let wrote = 0
    let previous = await current()
    if (previous === null) {
      wrote = (await tx.sundaySchoolAttendance.createMany({ data: [{ sessionId, personId, status: "PRESENT", markedById: g.actor }], skipDuplicates: true })).count
      if (wrote === 0) previous = await current()
    }
    if (wrote === 0 && previous === "ABSENT") {
      wrote = (await tx.sundaySchoolAttendance.updateMany({ where: { sessionId, personId, status: "ABSENT" }, data: { status: "PRESENT", markedById: g.actor } })).count
      if (wrote === 0) previous = await current()
    }
    if (wrote === 0) {
      // Still Absent after our conditional update missed: the row changed under us, so never report it as "already".
      if (previous === null || previous === "ABSENT") return { error: "Could not mark the badge, please scan again" }
      return { name, outcome: "already", status: previous }
    }
    await logAuditGuardedTx(tx, g.actor, "SS_ATTENDANCE_MARKED", ENTITY, classId, { date: g.ymd, personId, status: "PRESENT", previousStatus: previous })
    return { name, outcome: "marked", status: "PRESENT" }
  })
  if ("error" in r) return { error: r.error }
  if ("name" in r.value && r.value.outcome === "marked") revalidateRoll(classId)
  return r.value
}

type EditorGuard ={ error: string } | { session: Session | null }

/**
 * Demo block, feature check, manager role (canManageSundaySchool), valid ids,
 * live class — for roll-marker assignment.
 */
async function markerGuard(classId: number, userId: number): Promise<EditorGuard> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canManageSundaySchool)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  if (!isValidPgId(classId) || !isValidPgId(userId)) return { error: "Invalid input" }
  const cls = await prisma.sundaySchoolClass.findFirst({ where: { id: classId, archivedAt: null }, select: { id: true } })
  if (!cls) return { error: CLASS_GONE }
  return { session }
}

/**
 * Let a live TEACHER (or legacy EVENT_ORGANISER) login take this class's roll.
 * canManageSundaySchool-gated. Duplicate = success (unique classId_userId).
 */
export async function addRollMarker(classId: number, userId: number): Promise<ActionResult> {
  const g = await markerGuard(classId, userId)
  if ("error" in g) return { error: g.error }
  // findFirst so an archived (soft-deleted) user can't be assigned by id.
  const user = await prisma.user.findFirst({ where: { id: userId, archivedAt: null }, select: { role: true } })
  if (!user) return { error: "User not found" }
  if (user.role !== UserRole.TEACHER && user.role !== UserRole.EVENT_ORGANISER) {
    return { error: "User is not a teacher or event organiser" }
  }

  // Under the class lock, so an archive can't commit between the guard and the write.
  const r = await withAuditedLiveClass("addRollMarker", classId, async (tx) => {
    // Already assigned = success. createMany + skipDuplicates avoids a P2002
    // that would abort the transaction.
    const { count } = await tx.sundaySchoolRollMarker.createMany({ data: [{ classId, userId }], skipDuplicates: true })
    // Already assigned: nothing changed, no audit row.
    if (count > 0) await logAuditGuardedTx(tx, actorId(g.session), "SS_ROLL_MARKER_ADDED", ENTITY, classId, { targetUserId: userId })
  })
  if ("error" in r) return { error: r.error }
  revalidatePath(`/sunday-school/${classId}`)
  revalidatePath("/my-classes")
}

/** Remove a roll marker from a class (missing link = success). canManageSundaySchool-gated. */
export async function removeRollMarker(classId: number, userId: number): Promise<ActionResult> {
  // Not markerGuard/withAuditedLiveClass: removal must work on an archived class or a locked year,
  // or a teacher keeps read access to last year's roster until an admin unlocks it (AUD-5-30).
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canManageSundaySchool)
  if ("error" in gate) return gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  if (!isValidPgId(classId) || !isValidPgId(userId)) return { error: "Invalid input" }
  const failed = await runAuditedWrite("removeRollMarker", () => prisma.$transaction(async (tx) => {
    const { count } = await tx.sundaySchoolRollMarker.deleteMany({ where: { classId, userId } })
    // No such link: nothing changed, no audit row.
    if (count > 0) await logAuditGuardedTx(tx, gate.actor, "SS_ROLL_MARKER_REMOVED", ENTITY, classId, { targetUserId: userId })
  }))
  if (failed) return failed
  revalidatePath(`/sunday-school/${classId}`)
  revalidatePath("/my-classes")
}
