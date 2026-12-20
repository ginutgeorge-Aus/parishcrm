"use server"

// Sunday School enrolment CSV import (OSS-18). Both actions are
// canManageSundaySchool-gated (same as enrolChildren). Preview writes nothing;
// commit re-validates the same file inside one transaction, refuses if any row
// has an error, and audits with logAuditTx so the import rolls back with it.

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { actorId } from "@/lib/actor"
import { logAuditTx } from "@/lib/audit"
import { formDataArg, guardedAction } from "@/lib/guardedAction"
import { prisma } from "@/lib/prisma"
import { canManageSundaySchool } from "@/lib/roleGuard"
import { isP2002, isP2034, MIN_YEAR, MAX_YEAR } from "@/lib/validation"
import { MAX_ENROL_BYTES } from "@/lib/sundaySchoolCsv"
import { applyEnrolmentPlan, planEnrolmentImport, type EnrolPlan, type EnrolPlanRow } from "@/lib/sundaySchoolImport"
import { enrolCandidateWhere } from "@/lib/sundaySchoolAccess"
import { enrolmentLockKey } from "@/lib/sundaySchoolEnrolmentLock"
import { holdYear, isYearLockedTx, lockLiveClass, lockStateError, YEAR_LOCKED } from "@/lib/sundaySchoolYearLock"

const PERSON_GONE = "A student was archived while importing — try again"
const HAS_ERRORS = "Fix the rows with errors first, then upload the file again"
const RETRY = "Someone else just changed these enrolments — try again"

/** Preview payload: plain data safe to send to the client. */
export type EnrolImportPreview = {
  rows: Array<Omit<EnrolPlanRow, "personId" | "classId">>
  parseErrors: EnrolPlan["parseErrors"]
  errorCount: number
}
export type EnrolPreviewResult = { error: string } | { preview: EnrolImportPreview }
export type EnrolCommitResult = { error: string } | { success: string }

const yearArg = z.number({ error: "Invalid school year" }).int({ error: "Invalid school year" }).min(MIN_YEAR, { error: "Invalid school year" }).max(MAX_YEAR, { error: "Invalid school year" })

/** Read the uploaded CSV text, or an error for a missing or oversized file. */
async function readCsv(formData: FormData): Promise<{ error: string } | { content: string }> {
  const file = formData.get("file")
  if (!(file instanceof File)) return { error: "No file provided" }
  if (file.size > MAX_ENROL_BYTES) return { error: "File too large (max 1 MB)" }
  return { content: await file.text() }
}

/**
 * Validate an enrolment CSV against `year`'s classes and People and return a
 * per-row preview. Writes nothing. canManageSundaySchool-gated.
 * @param year school year (bound by the page)
 * @param formData holds the `file`
 */
export async function previewEnrolmentImport(year: number, formData: FormData): Promise<EnrolPreviewResult> {
  return guardedAction({ guard: canManageSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([yearArg, formDataArg]) }, [year, formData], async ({ session }, [year, formData]) => {
  const g = await readCsv(formData)
  if ("error" in g) return { error: g.error }
  if (await prisma.sundaySchoolYearLock.findUnique({ where: { year }, select: { year: true } })) return { error: YEAR_LOCKED }
  const plan = await planEnrolmentImport(prisma, year, g.content, session.user.role)
  return {
    preview: {
      rows: plan.rows.map(({ personId: _p, classId: _c, ...r }) => r),
      parseErrors: plan.parseErrors,
      errorCount: plan.errorCount,
    },
  }
  })
}

/**
 * Import the CSV in one transaction: year lock, class and person locks, then
 * all-or-nothing writes plus the audit row. Idempotent: rows already enrolled
 * in their class change nothing. canManageSundaySchool-gated.
 * @param year school year (bound by the page)
 * @param formData holds the `file` (the one previewed)
 */
export async function commitEnrolmentImport(year: number, formData: FormData): Promise<EnrolCommitResult> {
  return guardedAction({ guard: canManageSundaySchool, feature: "sundaySchool", blockInDemo: true, args: z.tuple([yearArg, formDataArg]) }, [year, formData], async ({ session }, [year, formData]) => {
  const g = await readCsv(formData)
  if ("error" in g) return { error: g.error }
  try {
    const out = await prisma.$transaction(async (tx) => {
      await holdYear(tx, year, "shared")
      if (await isYearLockedTx(tx, year)) return { error: YEAR_LOCKED }
      const role = session.user.role
      // First pass only finds the classes and people to lock; the plan that is
      // applied is re-read after the locks (below) so it reflects committed state.
      const first = await planEnrolmentImport(tx, year, g.content, role)
      if (first.errorCount > 0) return { error: HAS_ERRORS }
      const classIds = [...new Set(first.rows.flatMap((r) => (r.classId === undefined ? [] : [r.classId])))].sort((a, b) => a - b)
      // Archive-proof the classes (FOR SHARE) in ascending order, as enrolChildren does.
      for (const id of classIds) {
        const state = await lockLiveClass(tx, id)
        if (state !== "ok") return { error: lockStateError(state) }
      }
      const personIds = [...new Set(first.rows.flatMap((r) => (r.personId === undefined ? [] : [r.personId])))]
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      const live = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "Person" WHERE id = ANY(${personIds}) AND "archivedAt" IS NULL FOR SHARE`
      if (live.length !== personIds.length) return { error: PERSON_GONE }
      // Scope recheck for restricted roles (HEADMASTER: children only); the
      // Person rows are FOR SHARE locked above so a role change can't slip in.
      const scope = enrolCandidateWhere(role)
      if (Object.keys(scope).length > 0 && (await tx.person.count({ where: { id: { in: personIds }, archivedAt: null, ...scope } })) !== personIds.length) return { error: PERSON_GONE }
      // Serialise with enrolChildren and other imports per (person, year), sorted
      // to avoid deadlocks; a FIRST enrolment has no row to lock.
      for (const personId of [...personIds].sort((a, b) => a - b)) {
        // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${enrolmentLockKey(personId, year)}::bigint)` // nosemgrep: crm-no-raw-sql
      }
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      await tx.$queryRaw`
        SELECT id FROM "SundaySchoolEnrolment" WHERE "personId" = ANY(${personIds}) AND year = ${year} FOR UPDATE`
      // Re-plan under the locks: a move committed by a concurrent import is now visible.
      const plan = await planEnrolmentImport(tx, year, g.content, role)
      if (plan.errorCount > 0) return { error: RETRY }
      // A concurrent rename/archive can re-resolve a row to a class or person that was never locked.
      if (plan.rows.length !== first.rows.length || plan.rows.some((r, i) => r.classId !== first.rows[i].classId || r.personId !== first.rows[i].personId)) return { error: RETRY }
      const done = await applyEnrolmentPlan(tx, year, plan)
      await logAuditTx(tx, actorId(session), "SS_ENROL_IMPORTED", "SundaySchoolClass", undefined, { year, rows: plan.rows.length, ...done, classIds })
      return { done, classIds }
      // Up to MAX_ENROL_ROWS rows, a few statements per class.
    }, { timeout: 60_000 })
    if (!out.done) return { error: out.error ?? RETRY }
    revalidatePath("/sunday-school")
    for (const id of out.classIds) revalidatePath(`/sunday-school/${id}`)
    const { enrolled, moved, unchanged } = out.done
    return { success: `Enrolled ${enrolled}, moved ${moved}, unchanged ${unchanged}` }
  } catch (e) {
    if (isP2002(e) || isP2034(e)) return { error: RETRY }
    throw e
  }
  })
}
