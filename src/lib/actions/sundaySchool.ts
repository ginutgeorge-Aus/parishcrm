"use server"

// Sunday School (OSS-9) writes: classes, teachers, enrolment and the yearly
// rollover. View = canBrowseSundaySchool (pages); every mutation here =
// canManageSundaySchool (editors + HEADMASTER); year lock/unlock = ADMIN.

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import type { Session } from "next-auth"
import { z } from "zod"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { requireRole } from "@/lib/requireRole"
import { actorId } from "@/lib/actor"
import { auditTxErrorResult, logAuditGuardedTx, runAuditedValue } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { prisma } from "@/lib/prisma"
import { rateLimit } from "@/lib/rateLimit"
import type { Prisma } from "@/lib/generated/prisma/client"
import { canManageSundaySchool, isAdmin } from "@/lib/roleGuard"
import { isP2002, isP2034, isValidPgId, MIN_YEAR, MAX_YEAR } from "@/lib/validation"
import { ClassFormSchema, ROLLOVER_SOURCE_ERROR, currentSchoolYear, isRolloverSource, planRollover } from "@/lib/sundaySchool"
import { enrolCandidateWhere } from "@/lib/sundaySchoolAccess"
import { enrolmentLockKey } from "@/lib/sundaySchoolEnrolmentLock"
import { holdYear, isYearLockedTx, lockLiveClass, lockStateError, withAuditedLiveClass, YEAR_LOCKED } from "@/lib/sundaySchoolYearLock"
import type { ActionResult, ActionResultWithSuccess } from "./types"
import { featureGuard } from "@/lib/featureFlags"

const MAX_BATCH = 200
const MIN_ENROL_SEARCH = 2
const ENROL_SEARCH_LIMIT = 30
const ENROL_SEARCH_RATE = 60
const ENROL_SEARCH_WINDOW_MS = 60_000

/** One enrol-search hit: names only, plus the class they would be moved out of. */
export type EnrolCandidate = { id: number; name: string; familyName: string; isChild: boolean; currentClass: string | null }
const PERSON_GONE = "Person not found"
const NOT_TEACHER = "Tag this person as a Sunday school teacher first"
const ENTITY = "SundaySchoolClass"
const BUSY = "Another change was in progress. Please try again."
/** A rollover source year: an integer in range with a next year (undoRollover's argument). */
const SOURCE_YEAR_ARG = z.number({ error: "Invalid school year" }).int({ error: "Invalid school year" })
  .min(MIN_YEAR, { error: "Invalid school year" }).lt(MAX_YEAR, { error: "Invalid school year" })
const DUPLICATE_CLASS = "A class with this name and location already exists for that year (it may be archived)"

type Guard = { error: string } | { session: Session | null }
type ClassGuard = { error: string } | { session: Session | null; cls: { id: number; year: number } }

/**
 * Demo block, Sunday School feature check, manager role (canManageSundaySchool:
 * editors + HEADMASTER). Module-private ("use server" exports must be async actions).
 */
async function editor(): Promise<Guard> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(canManageSundaySchool)
  if ("error" in gate) return gate
  const { session } = gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  return { session }
}

/**
 * Shared guard for actions on an existing class: demo block, feature check, editor role, valid
 * id, live (non-archived) class. Returns the session + class year, or an error.
 */
async function editableClass(classId: number): Promise<ClassGuard> {
  const g = await editor()
  if ("error" in g) return g
  if (!isValidPgId(classId)) return { error: "Invalid class" }
  const cls = await prisma.sundaySchoolClass.findFirst({
    where: { id: classId, archivedAt: null },
    select: { id: true, year: true },
  })
  if (!cls) return { error: "Class not found" }
  return { session: g.session, cls }
}

/** Parse the class form; returns the data or the first validation message. */
function parseClassForm(formData: FormData): { error: string } | { data: z.output<typeof ClassFormSchema> } {
  const parsed = ClassFormSchema.safeParse({
    name: formData.get("name") ?? "",
    level: formData.get("level") ?? "",
    location: formData.get("location") ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" }
  return { data: parsed.data }
}

/** "1 child" / "2 children". */
function children(n: number): string {
  return `${n} ${n === 1 ? "child" : "children"}`
}

/** Create a class in `year` (bound by the page); redirects to the new class. canManageSundaySchool-gated. */
export async function createClass(year: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await editor()
  if ("error" in g) return { error: g.error }
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return { error: "Invalid school year" }
  const form = parseClassForm(formData)
  if ("error" in form) return { error: form.error }

  let id: number
  try {
    // Same table lock as rolloverYear, so a create and a rollover run one after
    // the other instead of interleaving.
    id = await prisma.$transaction(async (tx) => {
      // Year lock before the table lock — the order closers use (see holdYear).
      await holdYear(tx, year, "shared")
      // nosemgrep: crm-no-raw-sql — table lock; Prisma has no locking API
      await tx.$executeRaw`LOCK TABLE "SundaySchoolClass" IN SHARE ROW EXCLUSIVE MODE`
      // A rollover that committed first has locked the year; refuse the add.
      if (await isYearLockedTx(tx, year)) throw new Error(YEAR_LOCKED)
      const created = await tx.sundaySchoolClass.create({
        // createdAt set here (after the locks), not the DB default (transaction start): undoRollover compares it to the rollover audit time.
        data: { year, ...form.data, createdAt: new Date() }, select: { id: true },
      })
      await logAuditGuardedTx(tx, actorId(g.session), "SS_CLASS_CREATED", ENTITY, created.id, { year, ...form.data })
      return created.id
      // May queue behind a rollover (itself up to 60s), so outlast it.
    }, { timeout: 90_000 })
  } catch (e) {
    if (e instanceof Error && e.message === YEAR_LOCKED) return { error: YEAR_LOCKED }
    if (isP2002(e)) return { error: DUPLICATE_CLASS }
    const mapped = auditTxErrorResult(e, "createClass", BUSY)
    if (mapped) return mapped
    throw e
  }
  revalidatePath("/sunday-school")
  redirect(`/sunday-school/${id}`)
}

/** Edit a class's name, level and location (year is fixed). Redirects to the class. canManageSundaySchool-gated. */
export async function updateClass(id: number, _prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const g = await editableClass(id)
  if ("error" in g) return { error: g.error }
  const form = parseClassForm(formData)
  if ("error" in form) return { error: form.error }

  try {
    // Under the class + year-lock check: a class archived or locked since
    // editableClass() is left untouched.
    const r = await withAuditedLiveClass("updateClass", id, async (tx) => {
      await tx.sundaySchoolClass.updateMany({ where: { id, archivedAt: null }, data: form.data })
      await logAuditGuardedTx(tx, actorId(g.session), "SS_CLASS_UPDATED", ENTITY, id, form.data)
    }, "update")
    if ("error" in r) return { error: r.error }
  } catch (e) {
    if (isP2002(e)) return { error: DUPLICATE_CLASS }
    throw e
  }
  revalidatePath("/sunday-school")
  revalidatePath(`/sunday-school/${id}`)
  redirect(`/sunday-school/${id}`)
}

/** Archive (never delete) a class so enrolment/attendance history survives. canManageSundaySchool-gated. */
export async function archiveClass(id: number): Promise<ActionResult> {
  const g = await editableClass(id)
  if ("error" in g) return { error: g.error }
  // Archived by someone else, or year locked, since editableClass(): no row changed, no audit.
  const r = await withAuditedLiveClass("archiveClass", id, async (tx) => {
    await tx.sundaySchoolClass.updateMany({ where: { id, archivedAt: null }, data: { archivedAt: new Date() } })
    await logAuditGuardedTx(tx, actorId(g.session), "SS_CLASS_ARCHIVED", ENTITY, id, {})
  }, "update")
  if ("error" in r) return { error: r.error }
  revalidatePath("/sunday-school")
  revalidatePath(`/sunday-school/${id}`)
}

/**
 * Restore an archived class (clears archivedAt). canManageSundaySchool-gated. Refused when the class
 * is live already or its year is locked. Takes the year's shared advisory lock before the lock-row
 * check, like every other class write, so a concurrent rollover or lock can't interleave.
 * @param id the archived class to restore
 */
export async function restoreClass(id: number): Promise<ActionResult> {
  return guardedAction({ guard: canManageSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([pgIdArg]) }, [id],
    async ({ session }, [classId]): Promise<ActionResult> => {
      const cls = await prisma.sundaySchoolClass.findFirst({ where: { id: classId, archivedAt: { not: null } }, select: { year: true } })
      if (!cls) return { error: "Class not found" }
      const out = await runAuditedValue("restoreClass", () => prisma.$transaction(async (tx) => {
        await holdYear(tx, cls.year, "shared")
        if (await isYearLockedTx(tx, cls.year)) return "locked" as const
        const { count } = await tx.sundaySchoolClass.updateMany({ where: { id: classId, archivedAt: { not: null } }, data: { archivedAt: null } })
        if (count === 0) return "gone" as const
        await logAuditGuardedTx(tx, actorId(session), "SS_CLASS_RESTORED", ENTITY, classId, {})
        return "ok" as const
      }, { timeout: 90_000 }), BUSY)
      if ("error" in out) return { error: out.error }
      if (out.value === "locked") return { error: YEAR_LOCKED }
      if (out.value === "gone") return { error: "Class not found" }
      revalidatePath("/sunday-school")
      revalidatePath(`/sunday-school/${classId}`)
    })
}

/**
 * Assign a teacher. Only live People tagged SUNDAY_SCHOOL_TEACHER qualify, so
 * every teacher is on the clearance compliance list. Duplicate = success.
 */
export async function addTeacher(classId: number, personId: number): Promise<ActionResult> {
  const g = await editableClass(classId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  const person = await prisma.person.findFirst({
    where: { id: personId, archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } },
    select: { id: true },
  })
  if (!person) return { error: NOT_TEACHER }

  try {
    const r = await withAuditedLiveClass("addTeacher", classId, async (tx) => {
      // Re-check the tag under FOR SHARE: an untag (UPDATE on Person) waits for
      // this insert, or the insert is refused if the untag committed first.
      // nosemgrep: crm-no-raw-sql — row/table lock; Prisma has no locking API
      const ok = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "Person" WHERE id = ${personId} AND "archivedAt" IS NULL
          AND 'SUNDAY_SCHOOL_TEACHER' = ANY("ministryRoles") FOR SHARE`
      if (ok.length === 0) throw new Error(NOT_TEACHER)
      await tx.sundaySchoolTeacher.create({ data: { classId, personId } })
      await logAuditGuardedTx(tx, actorId(g.session), "SS_TEACHER_ADDED", ENTITY, classId, { personId })
    })
    if ("error" in r) return { error: r.error }
  } catch (e) {
    if (e instanceof Error && e.message === NOT_TEACHER) return { error: NOT_TEACHER }
    // Already assigned (unique classId_personId) — idempotent, nothing changed so no audit row (AUD-5-35).
    if (!isP2002(e)) throw e
    return
  }
  revalidatePath(`/sunday-school/${classId}`)
  revalidatePath("/sunday-school")
}

/** Remove a teacher from a class (missing link = success, no audit row). canManageSundaySchool-gated. */
export async function removeTeacher(classId: number, personId: number): Promise<ActionResult> {
  const g = await editableClass(classId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  const r = await withAuditedLiveClass("removeTeacher", classId, async (tx) => {
    const { count } = await tx.sundaySchoolTeacher.deleteMany({ where: { classId, personId } })
    // Nothing removed (no such link): no audit row (AUD-5-35).
    if (count > 0) await logAuditGuardedTx(tx, actorId(g.session), "SS_TEACHER_REMOVED", ENTITY, classId, { personId })
  })
  if ("error" in r) return { error: r.error }
  revalidatePath(`/sunday-school/${classId}`)
  revalidatePath("/sunday-school")
}

/**
 * Enrol (or move) children into a class. One class per child per year is a DB
 * unique (personId, year), so a child already enrolled elsewhere this year is
 * moved: their enrolment is re-pointed and `enrolledAt` restarts, which bounds
 * what their progress page lists for this class. Re-enrolling a child already
 * here changes nothing. canManageSundaySchool-gated; ids deduped and capped.
 * Roles without people access (HEADMASTER) may only enrol children
 * (`enrolCandidateWhere`); other ids get PERSON_GONE.
 */
export async function enrolChildren(classId: number, personIds: number[]): Promise<ActionResultWithSuccess> {
  const g = await editableClass(classId)
  if ("error" in g) return { error: g.error }
  if (!Array.isArray(personIds)) return { error: "Invalid person" }
  const ids = [...new Set(personIds)]
  if (ids.length === 0) return { error: "Pick at least one child" }
  if (ids.length > MAX_BATCH) return { error: "Too many people at once" }
  if (!ids.every(isValidPgId)) return { error: "Invalid person" }

  const year = g.cls.year
  // Same PERSON_GONE for "hidden from this role" as for "missing": a different
  // message would reveal which ids are adults.
  const found = await prisma.person.findMany({
    where: { id: { in: ids }, archivedAt: null, ...enrolCandidateWhere(g.session?.user?.role, year) },
    select: { id: true },
  })
  if (found.length !== ids.length) return { error: PERSON_GONE }
  let movedFrom: { classId: number }[] = []
  try {
    // FOR SHARE on the class row blocks a concurrent archive (its UPDATE needs
    // the row lock) until the enrolments commit, and fails if it already has.
    const state = await prisma.$transaction(async (tx) => {
      const lock = await lockLiveClass(tx, classId)
      if (lock !== "ok") return lock
      // Same for the people: an archive (UPDATE on Person) waits for these
      // enrolments, or they're refused if it already committed.
      // nosemgrep: crm-no-raw-sql — row/table lock; Prisma has no locking API
      const people = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "Person" WHERE id = ANY(${ids}) AND "archivedAt" IS NULL FOR SHARE`
      if (people.length !== ids.length) throw new Error(PERSON_GONE)
      // Scope recheck (AUD-5-01), restricted roles only: the Person rows are
      // FOR SHARE locked above, so a role change (UPDATE) can't slip in before
      // commit and this read holds at commit time.
      const scope = enrolCandidateWhere(g.session?.user?.role, year)
      if (Object.keys(scope).length > 0) {
        const stillEligible = await tx.person.count({ where: { id: { in: ids }, archivedAt: null, ...scope } })
        if (stillEligible !== ids.length) throw new Error(PERSON_GONE)
      }
      // Row locks can't serialise a FIRST enrolment (no row yet), so also take a
      // per-(person, year) advisory lock, in sorted order to avoid deadlocks.
      for (const personId of [...ids].sort((a, b) => a - b)) {
        // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${enrolmentLockKey(personId, year)}::bigint)` // nosemgrep: crm-no-raw-sql
      }
      // Lock the existing enrolment rows so a concurrent move can't change them
      // between this read and our write (stale movedFrom in audit/revalidation).
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      await tx.$queryRaw`
        SELECT id FROM "SundaySchoolEnrolment" WHERE "personId" = ANY(${ids}) AND year = ${year} FOR UPDATE`
      // Read inside the transaction (after the locks) so the audit count and the
      // revalidated paths reflect what this write actually moved.
      // Only a live class counts as a "move"; a row left in an archived class is
      // simply re-pointed (one enrolment per child per year).
      const existing = await tx.sundaySchoolEnrolment.findMany({
        where: { personId: { in: ids }, year },
        select: { personId: true, classId: true, class: { select: { archivedAt: true } } },
      })
      movedFrom = existing.filter((e) => e.classId !== classId && !e.class.archivedAt)
      // A move into this class restarts enrolledAt, so the child's progress page
      // doesn't list this class's rolls and exams from before they joined.
      // Re-enrolling a child already here leaves enrolledAt alone.
      await tx.sundaySchoolEnrolment.updateMany({
        where: { personId: { in: ids }, year, classId: { not: classId } },
        data: { classId, enrolledAt: new Date() },
      })
      for (const personId of ids) {
        await tx.sundaySchoolEnrolment.upsert({
          where: { personId_year: { personId, year } },
          create: { classId, personId, year, enrolledAt: new Date() },
          update: { classId },
        })
      }
      await logAuditGuardedTx(tx, actorId(g.session), "SS_ENROLLED", ENTITY, classId, { personIds: ids, moved: movedFrom.length })
      return "ok" as const
      // Up to MAX_BATCH sequential upserts — Prisma's 5s default is too tight.
    }, { timeout: 30_000 })
    if (state !== "ok") return { error: lockStateError(state) }
  } catch (e) {
    if (e instanceof Error && e.message === PERSON_GONE) return { error: PERSON_GONE }
    // Two editors enrolling the same child at once: both upserts take the insert path.
    if (isP2002(e)) return { error: "Someone else just changed these enrolments — try again" }
    const mapped = auditTxErrorResult(e, "enrolChildren", "Someone else just changed these enrolments — try again")
    if (mapped) return mapped
    throw e
  }
  revalidatePath(`/sunday-school/${classId}`)
  for (const m of new Set(movedFrom.map((e) => e.classId))) revalidatePath(`/sunday-school/${m}`)
  revalidatePath("/sunday-school")
  const movedNote = movedFrom.length ? ` (${movedFrom.length} moved from another class)` : ""
  return { success: `Enrolled ${ids.length}${movedNote}` }
}

/**
 * Search live people to enrol in a class (not already in it), by name or family name.
 * Replaces sending the whole roll to the browser. Returns names only, never contact
 * details. Same gate and role scope as `enrolChildren` (`enrolCandidateWhere`): a
 * restricted role (HEADMASTER) only ever finds children, whatever `childrenOnly` says.
 * Short queries return nothing; results are capped at `ENROL_SEARCH_LIMIT`; rate limited per actor.
 * @param classId the class being enrolled into
 * @param query free text, at most 3 words are used
 * @param childrenOnly true to restrict to people whose family role is Child
 */
export async function searchEnrolCandidates(
  classId: number,
  query: string,
  childrenOnly: boolean,
): Promise<{ error: string } | { people: EnrolCandidate[] }> {
  return guardedAction(
    {
      guard: canManageSundaySchool,
      feature: "sundaySchool",
      blockInDemo: true,
      args: z.tuple([pgIdArg, z.string().max(200, "Must be 200 characters or fewer"), z.boolean()]),
    },
    [classId, query, childrenOnly],
    async ({ session }, [classId, query, childrenOnly]) => {
      const cls = await prisma.sundaySchoolClass.findFirst({
        where: { id: classId, archivedAt: null },
        select: { id: true, year: true },
      })
      if (!cls) return { error: "Class not found" }
      const q = query.trim().slice(0, 100)
      if (q.length < MIN_ENROL_SEARCH) return { people: [] }
      if (!(await rateLimit(`ss-enrol-search:${actorId(session)}`, ENROL_SEARCH_RATE, ENROL_SEARCH_WINDOW_MS))) {
        return { error: "Too many searches. Wait a minute and try again." }
      }
      // Every word must be a real fragment: single letters would match almost everyone.
      // Escape LIKE wildcards: Prisma's insensitive `contains` is ILIKE and would treat a typed % or _ as a pattern.
      const terms = q.split(/\s+/).filter((t) => t.length >= MIN_ENROL_SEARCH).slice(0, 3).map((t) => t.replace(/[\\%_]/g, String.raw`\$&`))
      if (terms.length === 0) return { people: [] }
      const people = await prisma.person.findMany({
        where: {
          archivedAt: null,
          ...enrolCandidateWhere(session.user.role, cls.year),
          ...(childrenOnly ? { role: "CHILD" as const } : {}),
          sundaySchoolEnrolments: { none: { classId } },
          AND: terms.map((t) => ({
            OR: [
              { firstName: { contains: t, mode: "insensitive" as const } },
              { lastName: { contains: t, mode: "insensitive" as const } },
              { family: { name: { contains: t, mode: "insensitive" as const } } },
            ],
          })),
        },
        select: {
          id: true, firstName: true, lastName: true, role: true, family: { select: { name: true } },
          sundaySchoolEnrolments: { where: { year: cls.year, class: { archivedAt: null } }, select: { class: { select: { name: true } } } },
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        take: ENROL_SEARCH_LIMIT,
      })
      return {
        people: people.map((p) => ({
          id: p.id, name: `${p.firstName} ${p.lastName}`, familyName: p.family.name, isChild: p.role === "CHILD",
          currentClass: p.sundaySchoolEnrolments[0]?.class.name ?? null,
        })),
      }
    },
  )
}

/** Remove a child from a class (missing enrolment = success). canManageSundaySchool-gated. */
export async function unenrolChild(classId: number, personId: number): Promise<ActionResult> {
  const g = await editableClass(classId)
  if ("error" in g) return { error: g.error }
  if (!isValidPgId(personId)) return { error: "Invalid person" }
  const r = await withAuditedLiveClass("unenrolChild", classId, async (tx) => {
    const { count } = await tx.sundaySchoolEnrolment.deleteMany({ where: { classId, personId } })
    // Nothing removed (no such enrolment): no audit row, like removeTeacher.
    if (count > 0) await logAuditGuardedTx(tx, actorId(g.session), "SS_UNENROLLED", ENTITY, classId, { personId })
  })
  if ("error" in r) return { error: r.error }
  revalidatePath(`/sunday-school/${classId}`)
  revalidatePath("/sunday-school")
}

/**
 * Roll `fromYear` over to the next year in one transaction: copy every live
 * class and its teachers, then move each child up one level at the same
 * location (see planRollover). One-time: refused once next year has any class,
 * archived or not (archived classes still occupy the year). The source year is
 * then locked (SundaySchoolYearLock) against further edits. Inside the
 * transaction the class, teacher and enrolment tables are locked first, so
 * in-flight class/teacher/enrolment writes finish before the source is read
 * and new ones wait until the copy commits.
 */
export async function rolloverYear(fromYear: number): Promise<ActionResultWithSuccess> {
  const g = await editor()
  if ("error" in g) return { error: g.error }
  if (!Number.isInteger(fromYear) || fromYear < MIN_YEAR || fromYear >= MAX_YEAR) return { error: "Invalid school year" }
  // Only this year or last year: an old source year would copy stale classes that must be archived one by one (AUD-5-32).
  if (!isRolloverSource(fromYear)) return { error: ROLLOVER_SOURCE_ERROR }
  const toYear = fromYear + 1

  const ALREADY_ROLLED = `${toYear} already has classes — roll over is one-time`
  if ((await prisma.sundaySchoolClass.count({ where: { year: toYear } })) > 0) return { error: ALREADY_ROLLED }
  const NO_SOURCE = `No classes in ${fromYear} to roll over`
  const TARGET_LOCKED = `${toYear} is locked — unlock it before rolling over into it`
  let plan: ReturnType<typeof planRollover> = { classes: [], placements: [], unplaced: [] }
  let placed = 0
  let needPlacing = 0
  try {
    await prisma.$transaction(async (tx) => {
      // Waits for in-flight writes into fromYear; later ones queue and then
      // see the lock row written below (see holdYear). toYear too, so a
      // concurrent lock of the target year can't slip in. Ascending order.
      await holdYear(tx, fromYear, "exclusive")
      await holdYear(tx, toYear, "exclusive")
      // SHARE ROW EXCLUSIVE blocks every insert/update/delete on these tables
      // (and other rollovers) but not plain reads. At READ COMMITTED each later
      // statement sees everything committed before the lock was granted, so the
      // toYear check and the source read below can't miss a concurrent write.
      // nosemgrep: crm-no-raw-sql — table lock; Prisma has no locking API
      await tx.$executeRaw`LOCK TABLE "SundaySchoolClass", "SundaySchoolTeacher", "SundaySchoolEnrolment" IN SHARE ROW EXCLUSIVE MODE`
      // A manual lock that committed while we waited closes the source year too.
      if (await isYearLockedTx(tx, fromYear)) throw new Error(YEAR_LOCKED)
      // createClass refuses a locked year; the copy must too.
      if (await isYearLockedTx(tx, toYear)) throw new Error(TARGET_LOCKED)
      // Authoritative one-time guard.
      if ((await tx.sundaySchoolClass.count({ where: { year: toYear } })) > 0) throw new Error(ALREADY_ROLLED)
      const source = await tx.sundaySchoolClass.findMany({
        where: { year: fromYear, archivedAt: null },
        orderBy: [{ location: "asc" }, { level: "asc" }, { name: "asc" }],
        select: {
          id: true, name: true, level: true, location: true,
          // Same rule as addTeacher: only people still tagged as teachers carry over.
          teachers: {
            where: { person: { archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } } },
            select: { personId: true },
          },
          enrolments: { where: { person: { archivedAt: null } }, select: { personId: true } },
        },
      })
      if (source.length === 0) throw new Error(NO_SOURCE)

      plan = planRollover(source.map((c) => ({
        id: c.id, name: c.name, level: c.level, location: c.location,
        teacherPersonIds: c.teachers.map((t) => t.personId),
        childPersonIds: c.enrolments.map((e) => e.personId),
      })))
      // One insert; rows are matched back by (name, location) — unique within a
      // year — so correctness never depends on createManyAndReturn's row order.
      const created = await tx.sundaySchoolClass.createManyAndReturn({
        data: plan.classes.map((c) => ({ year: toYear, name: c.name, level: c.level, location: c.location })),
        select: { id: true, name: true, location: true },
      })
      const key = (name: string, location: string) => `${name}\u0000${location}`
      const idByKey = new Map(created.map((r) => [key(r.name, r.location), r.id]))
      const map = new Map(plan.classes.map((c) => [c.sourceId, idByKey.get(key(c.name, c.location))!]))
      const teachers = plan.classes.flatMap((c) =>
        c.teacherPersonIds.map((personId) => ({ classId: map.get(c.sourceId)!, personId })))
      if (teachers.length) await tx.sundaySchoolTeacher.createMany({ data: teachers, skipDuplicates: true })
      const enrolments = plan.placements.map((p) => ({ classId: map.get(p.targetSourceId)!, personId: p.personId, year: toYear }))
      // skipDuplicates: a child already enrolled in toYear keeps that place, so
      // report the rows actually written, not the plan.
      if (enrolments.length) placed = (await tx.sundaySchoolEnrolment.createMany({ data: enrolments, skipDuplicates: true })).count
      // Close the source year in the same transaction: edits that were waiting
      // on the table lock then see the lock row and are refused. Idempotent.
      await tx.sundaySchoolYearLock.upsert({ where: { year: fromYear }, create: { year: fromYear }, update: {} })
      // Planned moves skipped by skipDuplicates (child already enrolled in toYear)
      // are not placed by us either — count them as needing a hand.
      needPlacing = plan.unplaced.length + (plan.placements.length - placed)
      await logAuditGuardedTx(tx, actorId(g.session), "SS_ROLLOVER", ENTITY, Math.min(...map.values()), {
        fromYear, classes: plan.classes.length, placed, unplaced: needPlacing,
      })
      return map
      // LOCK TABLE may wait out an in-flight enrol batch (30s timeout) first.
    }, { isolationLevel: "ReadCommitted", timeout: 60_000 })
  } catch (e) {
    if (e instanceof Error && (e.message === ALREADY_ROLLED || e.message === NO_SOURCE || e.message === YEAR_LOCKED || e.message === TARGET_LOCKED)) return { error: e.message }
    // Deadlock/serialization failure (P2034): a concurrent write collided with the lock.
    const busy = `${toYear} was changed by someone else during roll over — try again`
    if (isP2034(e)) return { error: busy }
    const mapped = auditTxErrorResult(e, "rolloverYear", busy)
    if (mapped) return mapped
    // A concurrent rollover, or an archived toYear class with the same name and location.
    if (isP2002(e)) return { error: `${toYear} already has a class with the same name and location (it may be archived) — rename or remove it first` }
    throw e
  }

  revalidatePath("/sunday-school")
  return {
    success: `Created ${plan.classes.length} classes for ${toYear}; moved ${children(placed)}; ${needPlacing} need placing by hand`,
  }
}

/**
 * Undo a rollover while the new year is still untouched: deletes every class in `fromYear + 1`
 * (their teachers, enrolments and roll markers go with them) and re-opens `fromYear`. ADMIN only.
 * Refused once any new-year class has a roll session, exam or message, once classes or enrolments were
 * added to the new year after the rollover, when the new year is itself locked, or when no rollover
 * from `fromYear` is on record (source not locked / no new-year classes). Same
 * locks as rolloverYear, so it queues behind in-flight writes and blocks later ones.
 * @param fromYear the source year that was rolled over
 */
export async function undoRollover(fromYear: number): Promise<ActionResultWithSuccess> {
  return guardedAction({ guard: isAdmin, feature: "sundaySchool", blockInDemo: true, args: z.tuple([SOURCE_YEAR_ARG]) }, [fromYear],
    async ({ session }, [from]): Promise<ActionResultWithSuccess> => {
      if (!isRolloverSource(from)) return { error: ROLLOVER_SOURCE_ERROR }
      const toYear = from + 1
      const out = await runAuditedValue("undoRollover", () => prisma.$transaction(async (tx) => {
        await holdYear(tx, from, "exclusive")
        await holdYear(tx, toYear, "exclusive")
        // nosemgrep: crm-no-raw-sql — table lock; Prisma has no locking API
        await tx.$executeRaw`LOCK TABLE "SundaySchoolClass", "SundaySchoolTeacher", "SundaySchoolEnrolment" IN SHARE ROW EXCLUSIVE MODE`
        if (!(await isYearLockedTx(tx, from))) return `${from} is not locked, so there is no roll over to undo`
        if (await isYearLockedTx(tx, toYear)) return `${toYear} is locked — unlock it first`
        const inNew = { year: toYear }
        if ((await tx.sundaySchoolClass.count({ where: inNew })) === 0) return `${toYear} has no classes to remove`
        // Only a year that a rollover filled can be undone: find that rollover's audit row, and refuse
        // once classes or enrolments were added to the new year after it (hand-built or hand-placed).
        const rolled = await tx.auditLog.findFirst({
          where: { action: "SS_ROLLOVER", resourceType: ENTITY, metadata: { path: ["fromYear"], equals: from } },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        })
        if (!rolled) return `${toYear} was not created by a roll over from ${from}, so it can't be undone`
        const after = { gt: rolled.createdAt }
        const [lateClasses, lateEnrolments] = await Promise.all([
          tx.sundaySchoolClass.count({ where: { ...inNew, createdAt: after } }),
          tx.sundaySchoolEnrolment.count({ where: { ...inNew, enrolledAt: after } }),
        ])
        if (lateClasses + lateEnrolments > 0) return `${toYear} has been changed since the roll over — it can no longer be undone`
        const [sessions, exams, messages] = await Promise.all([
          tx.sundaySchoolSession.count({ where: { class: inNew } }),
          tx.sundaySchoolExam.count({ where: { class: inNew } }),
          tx.sundaySchoolMessage.count({ where: { class: inNew } }),
        ])
        if (sessions + exams + messages > 0) return `${toYear} already has rolls, exams or messages — it can no longer be undone`
        const { count } = await tx.sundaySchoolClass.deleteMany({ where: inNew })
        await tx.sundaySchoolYearLock.deleteMany({ where: { year: from } })
        await logAuditGuardedTx(tx, actorId(session), "SS_ROLLOVER_UNDONE", ENTITY, undefined, { fromYear: from, classesRemoved: count })
        return count
        // LOCK TABLE may wait out an in-flight enrol batch, like rolloverYear.
      }, { timeout: 60_000 }), `${toYear} was changed by someone else — try again`)
      if ("error" in out) return { error: out.error }
      if (typeof out.value === "string") return { error: out.value }
      revalidatePath("/sunday-school")
      return { success: `Removed ${out.value} classes from ${toYear} and re-opened ${from}` }
    })
}

/**
 * Manually lock a school year (an admin re-closing a year after an unlock).
 * ADMIN only. Takes the year's exclusive advisory lock (see holdYear) and the
 * same table lock as rolloverYear before writing the lock row, so in-flight
 * writes into the year finish first and later ones wait, then see the row.
 * Only a past year with live classes can be locked (what the page offers),
 * re-checked here so a direct call can't close the current or an empty year.
 * Already locked returns an error and audits nothing.
 */
export async function lockSundaySchoolYear(year: number): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return { error: "Invalid school year" }
  if (year >= currentSchoolYear()) return { error: "Only a past school year can be locked" }

  const NO_CLASSES = `No classes in ${year} to lock`
  const out = await runAuditedValue("lockSundaySchoolYear", () => prisma.$transaction(async (tx) => {
    await holdYear(tx, year, "exclusive")
    // nosemgrep: crm-no-raw-sql — table lock; Prisma has no locking API
    await tx.$executeRaw`LOCK TABLE "SundaySchoolClass", "SundaySchoolTeacher", "SundaySchoolEnrolment" IN SHARE ROW EXCLUSIVE MODE`
    // Under the table lock, so a concurrent archive can't empty the year after this check.
    if ((await tx.sundaySchoolClass.count({ where: { year, archivedAt: null } })) === 0) return null
    // skipDuplicates = ON CONFLICT DO NOTHING; count 0 = it was already locked.
    const { count: written } = await tx.sundaySchoolYearLock.createMany({ data: [{ year }], skipDuplicates: true })
    if (written > 0) await logAuditGuardedTx(tx, gate.actor, "SS_YEAR_LOCKED", ENTITY, undefined, { year })
    return written
    // LOCK TABLE may wait out an in-flight enrol batch, like rolloverYear.
  }, { timeout: 60_000 }), `${year} was changed by someone else — try again`)
  if ("error" in out) return { error: out.error }
  if (out.value === null) return { error: NO_CLASSES }
  if (out.value === 0) return { error: `${year} is already locked` }
  revalidatePath("/sunday-school")
  return { success: `Locked ${year}` }
}

/**
 * Re-open a school year closed by rollover (deletes its SundaySchoolYearLock
 * row). ADMIN only. Idempotent: an already-open year returns an error and
 * audits nothing. Rolling the year over again re-locks it.
 */
export async function unlockSundaySchoolYear(year: number): Promise<ActionResultWithSuccess> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const off = await featureGuard("sundaySchool")
  if (off) return off
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return { error: "Invalid school year" }

  const out = await runAuditedValue("unlockSundaySchoolYear", () => prisma.$transaction(async (tx) => {
    const { count } = await tx.sundaySchoolYearLock.deleteMany({ where: { year } })
    if (count > 0) await logAuditGuardedTx(tx, gate.actor, "SS_YEAR_UNLOCKED", ENTITY, undefined, { year })
    return count
  }), `${year} was changed by someone else — try again`)
  if ("error" in out) return { error: out.error }
  if (out.value === 0) return { error: `${year} is not locked` }
  revalidatePath("/sunday-school")
  return { success: `Unlocked ${year}` }
}
