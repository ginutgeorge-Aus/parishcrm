"use server"

import { requireRole } from "@/lib/requireRole"
import { revalidatePath } from "next/cache"
import { actorId } from "@/lib/actor"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { redirect } from "next/navigation"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { Prisma } from "@/lib/generated/prisma/client"
import { canEdit, isAdmin, canSeePastoralNotes } from "@/lib/roleGuard"
import { encryptPersonFields, PERSON_ENCRYPTED_KEYS } from "@/lib/personFields"
import { splitDecryptionPlaceholders } from "@/lib/cryptoCore"
import { logAuditManyTx, logAuditTx } from "@/lib/audit"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { countLinkedGivingTx } from "@/lib/linkedGivingRecords"
import { blockYearClosers, lockedYearRefs } from "@/lib/sundaySchoolYearLock"
import { parseOptimisticUpdatedAt, isP2003, isP2034 } from "@/lib/validation"
import { parseMinistryRoles } from "@/lib/ministryRoles"
import { EMERGENCY_NAME_MAX } from "@/lib/sundaySchoolRegistrationSchema"

const PersonSchema = z.object({
  firstName: z.string().min(1, "First name is required").max(100, "Must be 100 characters or fewer"),
  lastName: z.string().min(1, "Last name is required").max(100, "Must be 100 characters or fewer"),
  middleName: z.string().max(100, "Must be 100 characters or fewer").optional().transform((v) => v?.trim() || null),
  title: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  suffix: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  gender: z
    .enum(["MALE", "FEMALE", "OTHER"])
    .optional()
    .or(z.literal(""))
    .transform((v) => (v === "" || v === undefined ? null : v) as "MALE" | "FEMALE" | "OTHER" | null),
  dateOfBirth: z
    .string()
    .optional()
    .transform((v) => v?.trim() || null)
    // Stored as an encrypted string, but read paths do `new Date(...)` on it.
    // A malformed value becomes an Invalid Date that crashes the person/family
    // pages with a RangeError. Reject it at write instead of persisting
    // a landmine. `null` (no DOB) always passes.
    .refine((v) => v === null || !Number.isNaN(new Date(v).getTime()), "Invalid date of birth"),
  role: z.enum(["HEAD", "SPOUSE", "CHILD", "OTHER"]).default("OTHER"),
  classification: z.enum(["MEMBER", "VISITOR", "INACTIVE", "STUDENT"]).default("MEMBER"),
  email: z.string().email("Invalid email address").max(255, "Must be 255 characters or fewer").optional().or(z.literal("")).transform((v) => v || null),
  mobile: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  workPhone: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  homePhone: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  membershipDate: z
    .string()
    .optional()
    .transform((v) => (v ? new Date(v) : null))
    // Zod does not validate transform output — a malformed string yields an
    // Invalid Date that Postgres rejects with an unhandled 500. Reject it here.
    .refine((d) => d === null || !Number.isNaN(d.getTime()), "Invalid membership date"),
  baptismDate: z
    .string()
    .optional()
    .transform((v) => (v ? new Date(v) : null))
    .refine((d) => d === null || !Number.isNaN(d.getTime()), "Invalid baptism date"),
  // General notes share the 2000-char limit with Family.notes — both are brief
  // administrative annotations. pastoralNotes below is deliberately larger.
  notes: z.string().max(2000, "Must be 2,000 characters or fewer").optional().transform((v) => v?.trim() || null),
  // Stay optional (key may be absent) so the role-strip `delete` still type-checks,
  // but clear to null when submitted empty so a permitted role can blank the field.
  // 5000 (vs 2000 for general notes): pastoral records hold detailed care history,
  // not short admin notes — the larger cap is intentional, not an oversight.
  pastoralNotes: z.string().max(5000, "Must be 5,000 characters or fewer").optional().transform((v) => (v === undefined ? undefined : v.trim() || null)),
  emergencyContactName: z.string().max(EMERGENCY_NAME_MAX, `Must be ${EMERGENCY_NAME_MAX} characters or fewer`).optional().transform((v) => (v === undefined ? undefined : v.trim() || null)),
  emergencyContactPhone: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => (v === undefined ? undefined : v.trim() || null)),
  emailConsent: z.string().optional().transform((v) => v === "on"),
  bankingName: z.string().max(100, "Must be 100 characters or fewer").optional().transform((v) => v?.trim() || null),
})

import type { ActionResult } from "./types"

/**
 * Read the repeated `ministryRoles` form field and validate it. Absent field
 * means "no boxes ticked" and yields []. Returns null if any value is not a
 * known `MinistryRole`. Needs `getAll` because `Object.fromEntries(formData)`
 * keeps only the last value of a repeated key.
 */
function readMinistryRoles(formData: FormData) {
  return parseMinistryRoles(formData.getAll("ministryRoles").map(String))
}

export async function createPerson(
  familyId: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const { session } = gate

  // Validate the bound familyId — a stale/deleted id otherwise throws an
  // uncaught P2003 (raw 500) instead of a clean error. Archived
  // families are rejected too: a person created under one would be invisible
  // in every listing (they all filter on family archive state).
  const family = await prisma.family.findUnique({ where: { id: familyId }, select: { id: true, archivedAt: true } })
  if (!family || family.archivedAt) return { error: "Family not found" }

  const parsed = PersonSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const ministryRoles = readMinistryRoles(formData)
  if (ministryRoles === null) return { error: "Invalid ministry role" }

  const createData = { ...parsed.data }
  if (!canSeePastoralNotes(session?.user?.role)) {
    delete createData.pastoralNotes
    delete createData.emergencyContactName
    delete createData.emergencyContactPhone
  }
  encryptPersonFields(createData)
  // @@unique([familyId, firstName, lastName]) — a same-name person in this family
  // otherwise throws an unhandled P2002 (generic 500). Return a clean form error,
  // mirroring family.ts's unique-constraint handling.
  let person
  try {
    // Audit row commits with the create (AuditWriteError rolls it back).
    person = await prisma.$transaction(async (tx) => {
      const created = await tx.person.create({ data: { ...createData, ministryRoles, familyId, consentUpdatedAt: new Date() } })
      await logAuditGuardedTx(tx, gate.actor, "PERSON_CREATED", "Person", created.id, { familyId })
      return created
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "createPerson", "Another change was in progress. Please try again.")
    if (audited) return audited
    if (typeof e === "object" && e !== null && "code" in e && (e as { code?: unknown }).code === "P2002") {
      return { error: "A person with this name already exists in this family (it may be an archived member; an admin can restore it)" }
    }
    throw e
  }
  revalidatePath(`/families/${familyId}`)
  redirect(`/families/${familyId}`)
}

/**
 * Update a person from the edit form. Unreadable values that the form echoes
 * back as the "[decryption error]" placeholder are omitted from the write so
 * the stored ciphertext survives (AUD-1-03).
 * @param id Person.id
 * @param familyId expected family (IDOR guard)
 */
export async function updatePerson(
  id: number,
  familyId: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate
  const { session } = gate

  // Scope the update to the expected family, mirroring deletePerson.
  // The caller binds the person's family at page load; a mismatched id/familyId
  // pair means the bound args were tampered with, so reject rather than update.
  const existing = await prisma.person.findUnique({ where: { id }, select: { familyId: true, archivedAt: true, emailConsent: true } })
  if (existing?.familyId !== familyId) return { error: "Not found" }
  // A soft-archived person is not editable — the edit UI is unreachable for
  // archived records, but a direct action call must be rejected too.
  if (existing.archivedAt) return { error: "Not found" }

  // AUD-1-03: pull "[decryption error]" echoes out before validation (they fail
  // the email/date checks); the keys are dropped from the write further down.
  const { clean, omitted: omittedKeys } = splitDecryptionPlaceholders(Object.fromEntries(formData), PERSON_ENCRYPTED_KEYS)
  const parsed = PersonSchema.safeParse(clean)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const ministryRoles = readMinistryRoles(formData)
  if (ministryRoles === null) return { error: "Invalid ministry role" }

  const updateData = { ...parsed.data }
  if (!canSeePastoralNotes(session?.user?.role)) {
    delete updateData.pastoralNotes
    delete updateData.emergencyContactName
    delete updateData.emergencyContactPhone
  }
  // AUD-1-03: the edit form pre-fills from safeDecrypt; never write the
  // "[decryption error]" placeholder over an unreadable stored value.
  for (const key of omittedKeys) delete (updateData as Record<string, unknown>)[key]
  encryptPersonFields(updateData)

  // Optimistic concurrency: the edit form submits the row's last-seen
  // updatedAt. Guard the write on it so two editors saving the same person
  // can't silently clobber each other — a mismatch matches 0 rows and the
  // caller is told to reload. Same pattern as transaction.ts::updateTransaction.
  const seenAt = parseOptimisticUpdatedAt(formData)
  // Renaming this person to collide with a sibling violates
  // @@unique([familyId, firstName, lastName]) → P2002. Return a clean form error
  // instead of a generic 500, mirroring family.ts / createPerson above.
  let result
  try {
    // Audit row commits with the update; a stale-version write (count 0) writes none.
    result = await prisma.$transaction(async (tx) => {
      const res = await tx.person.updateMany({
        where: seenAt ? { id, updatedAt: seenAt } : { id },
        // Stamp only when consent actually flips, so the date means "consent last changed".
        data: {
          ...updateData,
          ministryRoles,
          ...(existing.emailConsent !== updateData.emailConsent ? { consentUpdatedAt: new Date() } : {}),
        },
      })
      if (res.count > 0) await logAuditGuardedTx(tx, gate.actor, "PERSON_UPDATED", "Person", id, { familyId, ministryRoles })
      return res
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "updatePerson", "Another change was in progress. Please try again.")
    if (audited) return audited
    if (typeof e === "object" && e !== null && "code" in e && (e as { code?: unknown }).code === "P2002") {
      return { error: "A person with this name already exists in this family (it may be an archived member; an admin can restore it)" }
    }
    throw e
  }
  if (result.count === 0) {
    return {
      error: "This person was changed by someone else since you opened it. Reload the page and reapply your edit.",
    }
  }
  revalidatePath(`/people/${id}`)
  // the family detail page also renders this person's name/dob/email/
  // mobile — createPerson and deletePerson both revalidate it, updatePerson
  // was the odd one out (stale data on back-nav/second tab until an unrelated
  // mutation revalidated it).
  revalidatePath(`/families/${familyId}`)
  redirect(`/people/${id}`)
}

/**
 * Archive a person (ADMIN only). AUD-5-07: the first, reversible step before any
 * permanent delete — mirrors archiveFamily. Hidden from lists/pages, nothing cascades.
 * @param id Person.id
 * @param familyId expected family (IDOR guard)
 */
export async function archivePerson(id: number, familyId: number): Promise<ActionResult> {
  return guardedAction(
    { guard: isAdmin, args: z.tuple([pgIdArg, pgIdArg]) },
    [id, familyId],
    async ({ session }, [id, familyId]): Promise<ActionResult> => {
      const person = await prisma.person.findUnique({ where: { id }, select: { familyId: true, archivedAt: true } })
      if (person?.familyId !== familyId) return { error: "Person not found" }
      if (person.archivedAt) return { error: "Person is already archived" }

      await prisma.$transaction(async (tx) => {
        await tx.person.update({ where: { id }, data: { archivedAt: new Date() } })
        await logAuditTx(tx, actorId(session), "PERSON_ARCHIVED", "Person", id, { familyId })
      })
      revalidatePath(`/families/${familyId}`)
      revalidatePath("/people")
      redirect(`/families/${familyId}`)
    },
  )
}

/**
 * Restore an individually archived person (ADMIN only). AUD-5-07: undoes archivePerson,
 * e.g. after archiving by mistake, or to reuse the name (Person is unique on family + name).
 * @param id Person.id
 * @param familyId expected family (IDOR guard)
 */
export async function restorePerson(id: number, familyId: number): Promise<ActionResult> {
  return guardedAction(
    { guard: isAdmin, args: z.tuple([pgIdArg, pgIdArg]) },
    [id, familyId],
    async ({ session }, [id, familyId]): Promise<ActionResult> => {
      const person = await prisma.person.findUnique({
        where: { id }, select: { familyId: true, archivedAt: true, family: { select: { archivedAt: true } } },
      })
      if (person?.familyId !== familyId) return { error: "Person not found" }
      if (!person.archivedAt) return { error: "Person is not archived" }
      // An archived family is restored as a whole (unarchiveFamily), never member by member.
      if (person.family.archivedAt) return { error: "Restore the family first" }

      // Conditional write: a family archived (or a person restored) concurrently since the read matches nothing.
      const restored = await prisma.$transaction(async (tx) => {
        const r = await tx.person.updateMany({
          where: { id, familyId, archivedAt: { not: null }, family: { archivedAt: null } },
          data: { archivedAt: null, archivedWithFamilyAt: null },
        })
        if (r.count === 0) return false
        await logAuditTx(tx, actorId(session), "PERSON_RESTORED", "Person", id, { familyId })
        return true
      })
      if (!restored) return { error: "Person could not be restored — reload and try again" }
      revalidatePath(`/families/${familyId}`)
      revalidatePath("/people")
      return undefined
    },
  )
}

/**
 * Mark a person deceased, or clear the mark (#3475). Editors. The person stays on the family and in
 * every record; the flag only stops birthday emails to them and anniversary emails to their couple.
 * Conditional write, so a repeat or a concurrent change is reported, not double-audited.
 * @param id Person.id
 * @param familyId expected family (IDOR guard)
 * @param deceased true to mark deceased, false to clear
 */
export async function setPersonDeceased(id: number, familyId: number, deceased: boolean): Promise<ActionResult> {
  return guardedAction(
    { guard: canEdit, args: z.tuple([pgIdArg, pgIdArg, z.boolean()]) },
    [id, familyId, deceased],
    async ({ session }, [id, familyId, deceased]): Promise<ActionResult> => {
      const person = await prisma.person.findUnique({ where: { id }, select: { familyId: true, archivedAt: true } })
      if (person?.familyId !== familyId || person.archivedAt) return { error: "Person not found" }
      const changed = await prisma.$transaction(async (tx) => {
        const r = await tx.person.updateMany({
          where: { id, familyId, archivedAt: null, deceasedAt: deceased ? null : { not: null } },
          data: { deceasedAt: deceased ? new Date() : null },
        })
        if (r.count === 0) return false
        await logAuditTx(tx, actorId(session), deceased ? "PERSON_MARKED_DECEASED" : "PERSON_DECEASED_CLEARED", "Person", id, { familyId })
        return true
      })
      if (!changed) return { error: deceased ? "Person is already marked deceased" : "Person is not marked deceased" }
      revalidatePath(`/people/${id}`)
      revalidatePath(`/families/${familyId}`)
      revalidatePath("/people/birthdays")
      revalidatePath("/people/anniversaries")
      return undefined
    },
  )
}

/**
 * Permanently delete an already-archived person (ADMIN only; AUD-5-07: archive first) unless giving/receipt or sacramental
 * register records link to them. Clearances cascade with the person, so each is audited as
 * CLEARANCE_REMOVED (cascade) in the same transaction as the delete.
 * @param id Person.id
 * @param familyId expected family (IDOR guard)
 */
export async function deletePerson(id: number, familyId: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  // IDOR guard: supplied familyId must scope the delete, not just
  // drive revalidate/redirect.
  const person = await prisma.person.findUnique({ where: { id }, select: { familyId: true, archivedAt: true } })
  if (person?.familyId !== familyId) return { error: "Person not found" }
  if (!person.archivedAt) return { error: "Archive this person first — only archived people can be permanently deleted." }

  // Transaction.personId, PettyCashReceipt.personId, DgrReceipt.personId are
  // all SetNull on delete — deleting an active donor would silently sever the
  // donor link on tax-deductible DGR receipts and giving records.
  // Mirror deleteFamily's linked-record guard (family.ts) and steer to
  // archiving the family instead, which soft-archives this person too.
  //
  // Count + delete run in one Serializable transaction, mirroring
  // deleteAccountGroup / deleteFund: those FKs are SET NULL, so a
  // giving/receipt row inserted between a separate count and the delete would
  // slip through and be silently orphaned. Only Serializable closes that
  // window — it aborts one side (P2034) when a concurrent insert conflicts
  // with the read.
  const linkedMsg = (n: number) =>
    `Cannot delete — ${n} linked giving/receipt record(s) reference this person. Archive the family instead.`
  const CONCURRENT_LINK_ERROR =
    "Cannot delete — a linked record was just added for this person. Archive the family instead."
  const lockedSsMsg = (n: number) =>
    `Cannot delete — ${n} Sunday School record(s) in a locked school year reference this person. Archive the family instead.`
  type DeleteOutcome =
    | { blocked: "linked" | "sacrament" | "lockedSs"; count: number }
    | { blocked: "notArchived" }
    | { blocked: null }
  // PersonClearance cascades on person delete; its ids/types are captured
  // inside the transaction so the removal can be audited (no decrypted values).
  const actor = gate.actor
  let outcome: DeleteOutcome
  try {
    outcome = await prisma.$transaction(
      async (tx): Promise<DeleteOutcome> => {
        // First statement, before the snapshot: see blockYearClosers (#234).
        await blockYearClosers(tx)
        // Re-check inside the Serializable tx: a concurrent restore must not let an active person be deleted.
        const current = await tx.person.findUnique({ where: { id }, select: { archivedAt: true } })
        if (!current?.archivedAt) return { blocked: "notArchived" }
        const linked = await countLinkedGivingTx(tx, { personId: id })
        const total = linked.transactions + linked.receipts
        if (total > 0) return { blocked: "linked", count: total }
        // SacramentRecord person/spouse FKs are Restrict: a register entry is a
        // permanent church record, so steer to archive instead of a P2003 500.
        const sacramentCount = await tx.sacramentRecord.count({ where: { OR: [{ personId: id }, { spouseId: id }] } })
        if (sacramentCount > 0) return { blocked: "sacrament", count: sacramentCount }
        // Cascading away teacher/enrolment/attendance rows would rewrite a
        // locked Sunday School year.
        const lockedSsCount = await lockedYearRefs(tx, id)
        if (lockedSsCount > 0) return { blocked: "lockedSs", count: lockedSsCount }
        const removedClearances = await tx.personClearance.findMany({
          where: { personId: id },
          select: { id: true, type: true },
        })
        // Follow-up tasks cascade as well; audited below like the clearances.
        const removedTasks = await tx.followUpTask.findMany({ where: { personId: id }, select: { id: true } })
        await tx.person.delete({ where: { id } })
        // Same transaction: a failed audit write rolls the delete back.
        await logAuditTx(tx, actor, "PERSON_DELETED", "Person", id, { familyId })
        await logAuditManyTx(
          tx,
          removedClearances.map((c) => ({
            userId: actor,
            action: "CLEARANCE_REMOVED",
            resourceType: "Person",
            resourceId: id,
            metadata: { type: c.type, clearanceId: c.id, cascade: true },
          })),
        )
        await logAuditManyTx(
          tx,
          removedTasks.map((t) => ({
            userId: actor,
            action: "FOLLOW_UP_DELETED",
            resourceType: "FollowUpTask",
            resourceId: t.id,
            metadata: { cascade: true, personId: id },
          })),
        )
        return { blocked: null }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    )
  } catch (e) {
    // P2034 = lost to a concurrent write referencing this person; P2003 = a
    // concurrent SacramentRecord insert hit the Restrict FK. Either way a
    // referencing row now exists (kind and count unknown from the aborted
    // read), so surface a neutral "archive instead" message.
    if (isP2034(e) || isP2003(e)) return { error: CONCURRENT_LINK_ERROR }
    throw e
  }
  if (outcome.blocked === "notArchived") return { error: "Archive this person first — only archived people can be permanently deleted." }
  if (outcome.blocked === "linked") return { error: linkedMsg(outcome.count) }
  if (outcome.blocked === "lockedSs") return { error: lockedSsMsg(outcome.count) }
  if (outcome.blocked === "sacrament") {
    return {
      error: `Cannot delete — ${outcome.count} sacramental register record(s) reference this person. Archive the family instead.`,
    }
  }

  revalidatePath(`/families/${familyId}`)
  redirect(`/families/${familyId}`)
}
