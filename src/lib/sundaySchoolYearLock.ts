// Sunday School year lock: a rollover closes its source year (a
// SundaySchoolYearLock row, written in the rollover transaction). Every write to
// a class, teacher, enrolment or roll goes through lockLiveClass() so the check
// shares a transaction — and the year's advisory lock — with the write.

import type { Prisma } from "@/lib/generated/prisma/client"
import { prisma } from "@/lib/prisma"
import { runAuditedValue } from "@/lib/auditGuard"
import { APP_TIMEZONE } from "@/lib/appConfig"

/** Shown when a mutation targets a year closed by rollover. */
export const YEAR_LOCKED = "This school year is locked — it can no longer be changed"

/** Shown when a mutation targets a class that is missing or archived. */
export const CLASS_GONE = "Class not found"

/** Outcome of lockLiveClass(): ok, class missing/archived, or its year is locked. */
export type ClassLockState = "ok" | "gone" | "locked"

/** First key of the per-year advisory lock (second key = school year). */
const YEAR_LOCK_NS = 7177

/**
 * Hold the year's advisory lock for the rest of the transaction: shared for a
 * write into the year, exclusive for closing it (rolloverYear,
 * lockSundaySchoolYear). The lock row alone can't order these — a writer that
 * read "no lock row" could still commit after the closer. Holding the advisory
 * lock across the check and the write means a closer waits for in-flight
 * writers, and a writer that queued behind a closer re-reads the committed row.
 * Closers must take it before their table locks, or a writer holding the
 * shared lock and waiting on the table lock would deadlock with them.
 */
export async function holdYear(tx: Prisma.TransactionClient, year: number, mode: "shared" | "exclusive"): Promise<void> {
  if (mode === "shared") {
    // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
    await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_advisory_xact_lock_shared(${YEAR_LOCK_NS}::int, ${year}::int)`
  } else {
    // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
    await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_advisory_xact_lock(${YEAR_LOCK_NS}::int, ${year}::int)`
  }
}

/**
 * Inside a transaction: read the live class's year (no row lock), take the year's shared
 * advisory lock (see holdYear), then FOR SHARE (or FOR UPDATE, see `mode`) on the class row (a
 * concurrent archive waits), then check the year's lock row. The year lock comes BEFORE the row
 * lock, the order closers and undoRollover use (exclusive year lock, then delete the class rows),
 * so neither side waits on the other while holding what it needs. A class's year never changes,
 * so the peeked year is the row's year. Returns "gone" for a missing/archived class (including
 * one archived while we queued for the year lock), "locked" when its year is closed.
 */
export async function lockLiveClass(
  tx: Prisma.TransactionClient,
  classId: number,
  mode: "share" | "update" = "share",
): Promise<ClassLockState> {
  // nosemgrep: crm-no-raw-sql — plain read to learn the year before locking in the closers' order
  const peek = await tx.$queryRaw<{ year: number }[]>`
    SELECT year FROM "SundaySchoolClass" WHERE id = ${classId} AND "archivedAt" IS NULL`
  if (peek.length === 0) return "gone"
  const { year } = peek[0]
  await holdYear(tx, year, "shared")
  // "update" for callers that then update the class row itself: two such
  // callers holding FOR SHARE would each wait to upgrade it and deadlock.
  const rows = mode === "update"
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    ? await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM "SundaySchoolClass" WHERE id = ${classId} AND "archivedAt" IS NULL FOR UPDATE`
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    : await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM "SundaySchoolClass" WHERE id = ${classId} AND "archivedAt" IS NULL FOR SHARE`
  if (rows.length === 0) return "gone"
  return (await isYearLockedTx(tx, year)) ? "locked" : "ok"
}

/**
 * User-facing message for a non-"ok" lockLiveClass() state.
 * @param state "gone" (class missing/archived) or "locked" (year closed)
 */
export function lockStateError(state: Exclude<ClassLockState, "ok">): string {
  return state === "locked" ? YEAR_LOCKED : CLASS_GONE
}

/**
 * Run `fn` in a transaction holding FOR SHARE (or FOR UPDATE, see `mode`) on
 * the live class row, so a concurrent archive waits until `fn` commits, and
 * `fn` is skipped if the class was archived, or its year locked by a rollover,
 * after the caller's guard (see lockLiveClass). Returns `{ live: false, error }`
 * when skipped. The 90s timeout outlasts a queue behind a rollover's writes
 * (itself up to 60s).
 * @param classId the class to lock
 * @param fn the write, run inside the locked transaction
 * @param mode "update" when `fn` updates the class row itself
 */
async function withLiveClass<T>(
  classId: number,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  mode: "share" | "update" = "share",
): Promise<{ live: false; error: string } | { live: true; value: T }> {
  return prisma.$transaction(async (tx) => {
    const state = await lockLiveClass(tx, classId, mode)
    if (state !== "ok") return { live: false as const, error: lockStateError(state) }
    return { live: true as const, value: await fn(tx) }
  }, { timeout: 90_000 })
}

/**
 * {@link withLiveClass} for a write that also writes its audit row on the transaction client
 * (`logAuditGuardedTx`): a failed audit write rolls the mutation back and a P2034 conflict becomes a
 * "try again" result, instead of a 500. Any other error is rethrown for the caller to map.
 * @param label action name for the server log
 * @param classId the class to lock
 * @param fn the write plus its audit row, run inside the locked transaction
 * @param mode "update" when `fn` updates the class row itself
 * @returns `{ value }` on success, or `{ error }` (class gone/year locked, audit failed, busy)
 */
export async function withAuditedLiveClass<T>(
  label: string,
  classId: number,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  mode: "share" | "update" = "share",
): Promise<{ error: string } | { value: T }> {
  const out = await runAuditedValue(label, () => withLiveClass(classId, fn, mode))
  if ("error" in out) return out
  return out.value.live ? { value: out.value.value } : { error: out.value.error }
}

/**
 * Live children enrolled in the class (optionally just `personIds`), with
 * FOR SHARE on both the enrolment and Person rows: a concurrent move, unenrol
 * or archive waits for the caller's write, or the write sees it already committed.
 * @param tx the caller's transaction
 * @param classId the class
 * @param personIds restrict to these children; omitted = whole class
 * @param joinedOnOrBefore church-local (APP_TIMEZONE) YYYY-MM-DD; whole-class only. Skips children enrolled after that
 *   date, so a bulk mark on a past roll date does not cover children who had not joined yet (AUD-5-29)
 */
export async function lockEnrolled(
  tx: Prisma.TransactionClient,
  classId: number,
  personIds?: number[],
  joinedOnOrBefore?: string,
): Promise<number[]> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = personIds
    ? await tx.$queryRaw<{ personId: number }[]>`
        SELECT e."personId" FROM "SundaySchoolEnrolment" e JOIN "Person" p ON p.id = e."personId"
        WHERE e."classId" = ${classId} AND e."personId" = ANY(${personIds}) AND p."archivedAt" IS NULL FOR SHARE`
    : joinedOnOrBefore
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      ? await tx.$queryRaw<{ personId: number }[]>`
        SELECT e."personId" FROM "SundaySchoolEnrolment" e JOIN "Person" p ON p.id = e."personId"
        WHERE e."classId" = ${classId} AND p."archivedAt" IS NULL
          AND (e."enrolledAt" AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TIMEZONE})::date <= ${joinedOnOrBefore}::date FOR SHARE`
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      : await tx.$queryRaw<{ personId: number }[]>`
        SELECT e."personId" FROM "SundaySchoolEnrolment" e JOIN "Person" p ON p.id = e."personId"
        WHERE e."classId" = ${classId} AND p."archivedAt" IS NULL FOR SHARE`
  return rows.map((r) => r.personId)
}

/**
 * Transactional lock-row check for a year. Callers must already hold the year's
 * advisory lock (holdYear) so the answer stays true until they commit.
 */
export async function isYearLockedTx(tx: Prisma.TransactionClient, year: number): Promise<boolean> {
  // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
  const rows = await tx.$queryRaw<{ year: number }[]>`
    SELECT year FROM "SundaySchoolYearLock" WHERE year = ${year} FOR SHARE`
  return rows.length > 0
}

/**
 * Orders a cascading delete against year closers (rolloverYear,
 * lockSundaySchoolYear). It takes ROW EXCLUSIVE on the class, teacher and enrolment
 * tables, which conflicts with the SHARE ROW EXCLUSIVE a closer holds while it
 * writes the lock row: a closer in flight finishes first, and one that starts
 * later waits for the delete. It must be the transaction's FIRST statement. A
 * Serializable/Repeatable Read snapshot freezes at the first SELECT or write,
 * and LOCK TABLE takes none, so later reads (lockedYearRefs) see a lock row the
 * closer committed while we waited. holdYear can't do this: it is a SELECT, so
 * the snapshot is taken before the wait.
 */
export async function blockYearClosers(tx: Prisma.TransactionClient): Promise<void> {
  // nosemgrep: crm-no-raw-sql — table lock; Prisma has no locking API
  await tx.$executeRaw`LOCK TABLE "SundaySchoolClass", "SundaySchoolTeacher", "SundaySchoolEnrolment" IN ROW EXCLUSIVE MODE`
}

/**
 * Count `personId`'s Sunday School rows (teacher, enrolment, attendance, exam
 * result) in
 * locked years. A hard person delete would cascade them away and rewrite closed
 * history, so deletePerson refuses while this is non-zero. Run it in the
 * delete's Serializable transaction, after blockYearClosers, so a concurrent
 * year lock either lands first (and is counted) or waits for the delete.
 */
export async function lockedYearRefs(tx: Prisma.TransactionClient, personId: number): Promise<number> {
  const years = (await tx.sundaySchoolYearLock.findMany({ select: { year: true } })).map((r) => r.year)
  if (years.length === 0) return 0
  const inLocked = { year: { in: years } }
  const [teaching, enrolled, marked, scored] = await Promise.all([
    tx.sundaySchoolTeacher.count({ where: { personId, class: inLocked } }),
    tx.sundaySchoolEnrolment.count({ where: { personId, ...inLocked } }),
    tx.sundaySchoolAttendance.count({ where: { personId, session: { class: inLocked } } }),
    tx.sundaySchoolExamResult.count({ where: { personId, exam: inLocked } }),
  ])
  return teaching + enrolled + marked + scored
}

/** Years (from `years`) that are locked, for pages deciding whether to show edit UI. */
export async function lockedYears(years: number[]): Promise<Set<number>> {
  if (years.length === 0) return new Set()
  const rows = await prisma.sundaySchoolYearLock.findMany({ where: { year: { in: years } }, select: { year: true } })
  return new Set(rows.map((r) => r.year))
}
