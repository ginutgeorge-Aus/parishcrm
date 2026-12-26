"use server"

// Sunday School exams: create/edit/archive an exam for a class, and enter a
// child's score. Gated by canMarkRoll (editors + HEADMASTER any class; an
// assigned TEACHER / EVENT_ORGANISER their own classes). Every write runs under
// the live-class lock, so a rolled-over (locked) year refuses changes.

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import type { Session } from "next-auth"
import { requireRole } from "@/lib/requireRole"
import { actorId } from "@/lib/actor"
import { logAuditGuardedTx } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { prisma } from "@/lib/prisma"
import { canManageSundaySchool, canMarkSomeSundaySchool } from "@/lib/roleGuard"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { CLASS_GONE, lockEnrolled, withAuditedLiveClass } from "@/lib/sundaySchoolYearLock"
import { ExamFormSchema, isDateInYear, parseScore } from "@/lib/sundaySchoolExam"
import { ymdToUtcDate } from "@/lib/venueUsage"
import { isP2002, isValidPgId } from "@/lib/validation"
import type { ActionResult } from "./types"
import { featureGuard } from "@/lib/featureFlags"

const ENTITY = "SundaySchoolExam"
const EXAM_GONE = "Exam not found"
const NOT_IN_CLASS = "Child is not in this class"
const DUPLICATE_EXAM = "This class already has an exam with that name on that date"

type ExamGuard = { error: string } | { actor: number; classId: number; year: number }
/** examGuard result: the class guard plus the exam's total marks (decimal string). */
type ExamTargetGuard = { error: string } | { actor: number; classId: number; year: number; totalMarks: string }

/** Thrown inside setExamScore's transaction when the locked total rejects the score. */
class ScoreRejected extends Error {}

/**
 * True when `e` is a Postgres check_violation (SQLSTATE 23514), as raised by CHECK constraints and the
 * score-vs-total trigger. Prisma wraps driver errors, so the code is searched on the error, its
 * `meta`, and the `cause` chain.
 */
function isCheckViolation(e: unknown): boolean {
  let cur: unknown = e
  for (let i = 0; i < 5 && cur && typeof cur === "object"; i++) {
    const o = cur as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } }; cause?: unknown; originalCode?: unknown }
    if (o.originalCode === "23514" || o.code === "23514" || o.meta?.code === "23514" || o.meta?.driverAdapterError?.cause?.originalCode === "23514") return true
    cur = o.cause
  }
  return false
}

type Preamble = { error: string } | { session: Session & { user: NonNullable<Session["user"]> } }

/**
 * Demo block, signed in, coarse role, feature check: runs before any DB read.
 * Module-private ("use server" exports must be async actions).
 */
async function examPreamble(): Promise<Preamble> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canMarkSomeSundaySchool)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  return { session: { ...session, user: session.user } }
}

/**
 * Per-class checks once the preamble passed: valid class id, canMarkRoll for
 * that class, live class. Returns the actor and class year.
 * @param session the authenticated session
 * @param classId the class to act on
 */
async function classChecks(session: Session & { user: NonNullable<Session["user"]> }, classId: number): Promise<ExamGuard> {
  if (!isValidPgId(classId)) return { error: "Invalid class" }
  const actor = actorId(session)
  if (!(await canMarkRoll(actor, classId, session.user.role))) return { error: "Unauthorized" }
  const cls = await prisma.sundaySchoolClass.findFirst({ where: { id: classId, archivedAt: null }, select: { id: true, year: true } })
  if (!cls) return { error: CLASS_GONE }
  return { actor, classId: cls.id, year: cls.year }
}

/**
 * Shared guard: preamble (demo, auth, role, feature), then the class checks.
 * @param classId the class to act on
 */
async function examClassGuard(classId: number): Promise<ExamGuard> {
  const pre = await examPreamble()
  if ("error" in pre) return pre
  return classChecks(pre.session, classId)
}

/**
 * Resolve a live exam by id and run the class checks on its class. The
 * preamble runs first so no exam lookup happens before authz or the feature
 * check. Callers who can only mark assigned classes (TEACHER, EVENT_ORGANISER)
 * get "Unauthorized" for missing, archived and other-class exams alike, so exam
 * ids can't be enumerated; roles that may act on any class get "Exam not found".
 * @param examId the exam to act on
 */
async function examGuard(examId: number): Promise<ExamTargetGuard> {
  const pre = await examPreamble()
  if ("error" in pre) return pre
  if (!isValidPgId(examId)) return { error: "Invalid exam" }
  const exam = await prisma.sundaySchoolExam.findFirst({
    where: { id: examId, archivedAt: null },
    select: { classId: true, totalMarks: true },
  })
  if (!exam) return { error: canManageSundaySchool(pre.session.user.role) ? EXAM_GONE : "Unauthorized" }
  const g = await classChecks(pre.session, exam.classId)
  if ("error" in g) return g
  return { ...g, totalMarks: exam.totalMarks.toString() }
}

/** Parse the exam form against the class year; returns data or the first message. */
function parseExamForm(formData: FormData, year: number): { error: string } | { data: { name: string; date: Date; totalMarks: string } } {
  const parsed = ExamFormSchema.safeParse({
    name: formData.get("name") ?? "",
    date: formData.get("date") ?? "",
    totalMarks: formData.get("totalMarks") ?? "",
  })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }
  if (!isDateInYear(parsed.data.date, year)) return { error: `Exam date must be a valid date in ${year}` }
  return { data: { name: parsed.data.name, date: ymdToUtcDate(parsed.data.date), totalMarks: parsed.data.totalMarks } }
}

/** Refresh every page that lists a class's exams. */
function revalidateExams(classId: number): void {
  revalidatePath(`/sunday-school/${classId}/exams`)
  revalidatePath(`/my-classes/${classId}/exams`)
}

/**
 * Run a write and turn a unique-index violation (P2002) into "dup". The partial
 * unique index on live exams is the backstop for writers that skip the class lock.
 * @param write the pending write
 */
async function orDup<T>(write: Promise<T>): Promise<T | "dup"> {
  try {
    return await write
  } catch (e) {
    if (isP2002(e)) return "dup"
    throw e
  }
}

/** Create an exam (name, date in the class year, total marks) for a class. canMarkRoll-gated. */
export async function createExam(classId: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await examClassGuard(classId)
  if ("error" in g) return { error: g.error }
  const form = parseExamForm(formData, g.year)
  if ("error" in form) return { error: form.error }

  // FOR UPDATE on the class serialises concurrent creates, so two double-submits
  // can't both pass the duplicate check.
  const r = await orDup(withAuditedLiveClass("createExam", g.classId, async (tx) => {
    const dup = await tx.sundaySchoolExam.count({
      where: { classId: g.classId, year: g.year, name: { equals: form.data.name, mode: "insensitive" }, date: form.data.date, archivedAt: null },
    })
    if (dup > 0) return null
    const created = await tx.sundaySchoolExam.create({ data: { classId: g.classId, year: g.year, ...form.data }, select: { id: true } })
    await logAuditGuardedTx(tx, g.actor, "SS_EXAM_CREATED", ENTITY, created.id, { classId: g.classId, name: form.data.name, totalMarks: form.data.totalMarks })
    return created
  }, "update"))
  if (r === "dup") return { error: DUPLICATE_EXAM }
  if ("error" in r) return { error: r.error }
  if (r.value === null) return { error: DUPLICATE_EXAM }
  revalidateExams(g.classId)
}

/**
 * Edit an exam's name, date and total marks. Refused when the new total is
 * below an already-entered score. canMarkRoll-gated.
 */
export async function updateExam(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await examGuard(id)
  if ("error" in g) return { error: g.error }
  const form = parseExamForm(formData, g.year)
  if ("error" in form) return { error: form.error }

  const r = await orDup(withAuditedLiveClass("updateExam", g.classId, async (tx) => {
    // FOR UPDATE on the exam: a concurrent setExamScore (FOR SHARE) either
    // commits first (and its score is counted below) or waits and re-reads the
    // new total.
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    const live = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM "SundaySchoolExam" WHERE id = ${id} AND "archivedAt" IS NULL FOR UPDATE`
    if (live.length === 0) return "gone" as const
    const over = await tx.sundaySchoolExamResult.count({ where: { examId: id, score: { gt: form.data.totalMarks } } })
    if (over > 0) return "over" as const
    const dup = await tx.sundaySchoolExam.count({
      where: { id: { not: id }, classId: g.classId, year: g.year, name: { equals: form.data.name, mode: "insensitive" }, date: form.data.date, archivedAt: null },
    })
    if (dup > 0) return "dup" as const
    const { count } = await tx.sundaySchoolExam.updateMany({ where: { id, archivedAt: null }, data: form.data })
    if (count === 0) return "gone" as const
    await logAuditGuardedTx(tx, g.actor, "SS_EXAM_UPDATED", ENTITY, id, { classId: g.classId, name: form.data.name, totalMarks: form.data.totalMarks })
    return "ok" as const
  }, // "update" lock mode: FOR UPDATE on the class serialises concurrent edits
  // and creates, so two of them can't both pass the duplicate check.
  "update"))
  if (r === "dup") return { error: DUPLICATE_EXAM }
  if ("error" in r) return { error: r.error }
  if (r.value === "over") return { error: "Total marks is below a score already entered" }
  if (r.value === "dup") return { error: DUPLICATE_EXAM }
  if (r.value === "gone") return { error: EXAM_GONE }
  revalidateExams(g.classId)
}

/**
 * Archive (never delete) an exam so its results survive. Managers only
 * (canManageSundaySchool): restoring is a manager action too (restoreExam), so a teacher must not hide a whole exam (AUD-5-33).
 */
export async function archiveExam(id: number): Promise<ActionResult> {
  const pre = await examPreamble()
  if ("error" in pre) return pre
  if (!canManageSundaySchool(pre.session.user.role)) return { error: "Unauthorized" }
  const g = await examGuard(id)
  if ("error" in g) return { error: g.error }
  const r = await withAuditedLiveClass("archiveExam", g.classId, async (tx) => {
    const { count } = await tx.sundaySchoolExam.updateMany({ where: { id, archivedAt: null }, data: { archivedAt: new Date() } })
    if (count > 0) await logAuditGuardedTx(tx, g.actor, "SS_EXAM_ARCHIVED", ENTITY, id, { classId: g.classId })
    return count
  })
  if ("error" in r) return { error: r.error }
  if (r.value === 0) return { error: EXAM_GONE }
  revalidateExams(g.classId)
}

/**
 * Restore an archived exam (clears archivedAt) so it and its marks show again. Managers only, like
 * archiveExam. Refused when the class is archived or its year is locked (the live-class lock), and
 * when a live exam with the same name and date now exists in the class.
 * @param id the archived exam to restore
 */
export async function restoreExam(id: number): Promise<ActionResult> {
  return guardedAction({ guard: canManageSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([pgIdArg]) }, [id],
    async ({ session }, [examId]): Promise<ActionResult> => {
      if (!session.user) return { error: "Unauthorized" }
      const exam = await prisma.sundaySchoolExam.findFirst({
        where: { id: examId, archivedAt: { not: null } },
        select: { classId: true, year: true, name: true, date: true },
      })
      if (!exam) return { error: EXAM_GONE }
      const g = await classChecks({ ...session, user: session.user }, exam.classId)
      if ("error" in g) return g
      // "update" lock on the class serialises this with createExam/updateExam duplicate checks.
      const r = await orDup(withAuditedLiveClass("restoreExam", g.classId, async (tx) => {
        // Re-read under the class lock: another manager may have renamed or restored it since the guard.
        const cur = await tx.sundaySchoolExam.findFirst({
          where: { id: examId, classId: g.classId, archivedAt: { not: null } },
          select: { year: true, name: true, date: true },
        })
        if (!cur) return "gone" as const
        const dup = await tx.sundaySchoolExam.count({
          where: { id: { not: examId }, classId: g.classId, year: cur.year, name: { equals: cur.name, mode: "insensitive" }, date: cur.date, archivedAt: null },
        })
        if (dup > 0) return "dup" as const
        const { count } = await tx.sundaySchoolExam.updateMany({ where: { id: examId, archivedAt: { not: null } }, data: { archivedAt: null } })
        if (count === 0) return "gone" as const
        await logAuditGuardedTx(tx, g.actor, "SS_EXAM_RESTORED", ENTITY, examId, { classId: g.classId })
        return "ok" as const
      }, "update"))
      if (r === "dup") return { error: DUPLICATE_EXAM }
      if ("error" in r) return { error: r.error }
      if (r.value === "dup") return { error: DUPLICATE_EXAM }
      if (r.value === "gone") return { error: EXAM_GONE }
      revalidateExams(g.classId)
    })
}

/**
 * Set one child's score for an exam; `raw` blank clears it (row deleted, "0" is
 * a real mark). Score is 0..total, 2 dp max. The child must be enrolled (live)
 * in the exam's class; clearing an existing mark is always allowed.
 * markedById = the caller. canMarkRoll-gated.
 */
export async function setExamScore(examId: number, personId: number, raw: string): Promise<ActionResult> {
  const g = await examGuard(examId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  // A malformed (non-text) score must be refused, not treated as blank (which deletes the mark).
  if (typeof raw !== "string") return { error: "Invalid score" }
  const score = parseScore(raw, g.totalMarks)
  if (!score.ok) return { error: score.error }

  try {
    const r = await withAuditedLiveClass("setExamScore", g.classId, async (tx) => {
      // FOR SHARE on the exam: it may have been archived since the guard, and a
      // concurrent updateExam (FOR UPDATE) may have lowered the total — re-check
      // the score against the committed total while holding the lock.
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      const exam = await tx.$queryRaw<{ totalMarks: string }[]>`
        SELECT "totalMarks"::text AS "totalMarks" FROM "SundaySchoolExam"
        WHERE id = ${examId} AND "archivedAt" IS NULL FOR SHARE`
      if (exam.length === 0) throw new Error(EXAM_GONE)
      const prior = await tx.sundaySchoolExamResult.findUnique({
        where: { examId_personId: { examId, personId } },
        select: { score: true },
      })
      const previous = prior ? prior.score.toString() : null
      if (score.value === null) {
        const { count } = await tx.sundaySchoolExamResult.deleteMany({ where: { examId, personId } })
        // Nothing to clear: no change, no audit row.
        if (count > 0) await logAuditGuardedTx(tx, g.actor, "SS_EXAM_SCORE_SET", ENTITY, examId, { personId, previousScore: previous, newScore: null, cleared: true })
        return
      }
      // FOR SHARE on enrolment + Person: a concurrent move/unenrol/archive waits.
      const enrolled = await lockEnrolled(tx, g.classId, [personId])
      if (enrolled.length === 0) throw new Error(NOT_IN_CLASS)
      const fresh = parseScore(score.value, exam[0].totalMarks)
      if (!fresh.ok) throw new ScoreRejected(fresh.error)
      await tx.sundaySchoolExamResult.upsert({
        where: { examId_personId: { examId, personId } },
        create: { examId, personId, score: score.value, markedById: g.actor },
        update: { score: score.value, markedById: g.actor },
      })
      await logAuditGuardedTx(tx, g.actor, "SS_EXAM_SCORE_SET", ENTITY, examId, { personId, previousScore: previous, newScore: score.value, cleared: false })
    })
    if ("error" in r) return { error: r.error }
  } catch (e) {
    if (e instanceof ScoreRejected) return { error: e.message }
    // The score-vs-total DB trigger (ss_exam_result_score_max) raises check_violation (23514)
    // when a score slips past the app re-check; surface it as a normal validation error.
    if (isCheckViolation(e)) return { error: "Score cannot exceed the exam's total marks" }
    if (e instanceof Error && (e.message === EXAM_GONE || e.message === NOT_IN_CLASS)) return { error: e.message }
    throw e
  }
  revalidateExams(g.classId)
}
