"use server"

import { requireRole, requireRoleOnly } from "@/lib/requireRole"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { countLinkedGivingTx } from "@/lib/linkedGivingRecords"
import { canEdit, isAdmin } from "@/lib/roleGuard"
import { toCents } from "@/lib/formatting"
import { encryptFamilyFields, FAMILY_ENCRYPTED_KEYS } from "@/lib/familyFields"
import { splitDecryptionPlaceholders } from "@/lib/cryptoCore"
import { logAuditManyTx, logAuditTx } from "@/lib/audit"
import { MONEY_DECIMAL_RE, isP2003, isP2034, parseOptimisticUpdatedAt } from "@/lib/validation"
import { retentionFloor } from "@/lib/retention"
import {
  countReassignSteps, planFundraiserReassign, reassignFundraiserEntriesTx, unlinkFundraiserEntriesTx,
  type FundraiserReassignCounts, type FundraiserReassignResult,
} from "@/lib/fundraiserFamilyLink"
import { AuditWriteError, auditWriteFailedResult, auditTxErrorResult, logAuditGuardedTx } from "@/lib/auditGuard"
import { expireOpenFundraiserCheckouts } from "@/lib/fundraiserCheckout"
import { isFeatureOn } from "@/lib/featureFlags"
import { lockMergeSubmissions } from "@/lib/familySubmissionLock"
import { planFamilyMergeFill } from "@/lib/familyMergeFill"

// Upper bound on monthly subscription dues — sanity cap, not a business rule.
const MAX_MONTHLY_DUES_DOLLARS = 100_000

const FamilySchema = z.object({
  name: z.string().min(1, "Name is required").max(200, "Must be 200 characters or fewer"),
  // Optional — non-member families have no member number. Blank → null.
  memberNo: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  address: z.string().max(500, "Must be 500 characters or fewer").optional().transform((v) => v?.trim() || null),
  suburb: z.string().max(100, "Must be 100 characters or fewer").optional().transform((v) => v?.trim() || null),
  state: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  postcode: z.string().max(20, "Must be 20 characters or fewer").optional().transform((v) => v?.trim() || null),
  homePhone: z.string().max(50, "Must be 50 characters or fewer").optional().transform((v) => v?.trim() || null),
  status: z.enum(["ACTIVE", "INACTIVE", "VISITOR"]).default("ACTIVE"),
  joinedDate: z
    .string()
    .optional()
    .transform((v) => (v ? new Date(v) : null))
    // Zod does not validate transform output — a malformed string yields an
    // Invalid Date that Postgres rejects with an unhandled 500. Reject it here.
    .refine((d) => d === null || !Number.isNaN(d.getTime()), "Invalid joined date"),
  marriageDate: z
    .string()
    .optional()
    .transform((v) => (v ? new Date(v) : null))
    .refine((d) => d === null || !Number.isNaN(d.getTime()), "Invalid marriage date"),
  // Expected monthly subscription dues (custom per family). Blank → null (no obligation).
  monthlyDues: z
    .string()
    .optional()
    // Keep as a validated string and pass it straight to the Decimal(10,2)
    // column — never parseFloat into a JS number before storage.
    .transform((v) => v?.trim() || null)
    .refine(
      (v) => v === null || (MONEY_DECIMAL_RE.test(v) && toCents(v) <= MAX_MONTHLY_DUES_DOLLARS * 100),
      "Monthly dues must be a positive amount"
    ),
  notes: z.string().max(2000, "Must be 2,000 characters or fewer").optional().transform((v) => v?.trim() || null),
  // Checkbox: present ("on") when ticked, absent when not.
  noGreetings: z.string().optional().transform((v) => v === "on"),
})

import type { ActionResult } from "./types"

// Encrypt-on-write for the Family PII fields, in place. Empty/whitespace-only
// values are already normalised to null by the schema, so the truthy guards skip
// them — an empty string is never written as plaintext PII (AUDIT-021).
// Shared by create + update so the field list can't drift between them.
// Definition lives in lib/familyFields.ts so approveFamilyUpdate can reuse it
// without importing a non-async symbol from this "use server" module.

/** Create a family from the new-family form. While Subscription dues is off, no dues are written. */
export async function createFamily(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate

  const parsed = FamilySchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const createData = { ...parsed.data }
  // The dues field is hidden while Subscription dues is off: write no dues
  // (no auto-fill). Checked server-side too, so a stale form can't set dues
  // after the feature is off. A submitted amount is FamilySchema-validated
  // (MONEY_DECIMAL_RE + cap) above.
  if (!formData.has("monthlyDues") || !(await isFeatureOn("dues"))) createData.monthlyDues = null
  encryptFamilyFields(createData)

  let newId: number
  try {
    // Audit row commits with the create (AuditWriteError rolls it back).
    newId = await prisma.$transaction(async (tx) => {
      const family = await tx.family.create({ data: createData })
      await logAuditGuardedTx(tx, gate.actor, "FAMILY_CREATED", "Family", family.id, { monthlyDues: createData.monthlyDues, noGreetings: createData.noGreetings })
      return family.id
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "createFamily", "Another change was in progress. Please try again.")
    if (audited) return audited
    const msg = e instanceof Error ? e.message : ""
    if (msg.includes("Unique constraint") && msg.includes("memberNo"))
      return { error: "Member number already in use" }
    if (msg.includes("Unique constraint"))
      return { error: "A family with this name already exists" }
    throw e
  }

  revalidatePath("/families")
  redirect(`/families/${newId}`)
}

/** Update a family from the edit form, with an optimistic-concurrency check. Keeps stored dues while Subscription dues is off, and never overwrites an unreadable field with the "[decryption error]" placeholder (AUD-1-03). */
export async function updateFamily(
  id: number,
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const gate = await requireRole(canEdit)
  if ("error" in gate) return gate

  const existing = await prisma.family.findUnique({ where: { id }, select: { id: true, archivedAt: true } })
  if (!existing) return { error: "Not found" }
  // A soft-archived family is frozen — the UI never offers its edit form, but
  // updateFamily is a directly-callable "use server" action, so block a direct
  // call from mutating an archived family (defense-in-depth, same guard as
  // approveMembershipApplication's archived-merge check). Return the
  // not-found shape so archived state isn't leaked to the caller.
  if (existing.archivedAt) return { error: "Not found" }

  const { clean, omitted: omittedKeys } = splitDecryptionPlaceholders(Object.fromEntries(formData), FAMILY_ENCRYPTED_KEYS)
  const parsed = FamilySchema.safeParse(clean)
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  const updateData: Partial<typeof parsed.data> = { ...parsed.data }
  // The dues field is hidden while Subscription dues is off: keep the stored
  // value. Checked server-side too, so a stale form can't overwrite it.
  if (!formData.has("monthlyDues") || !(await isFeatureOn("dues"))) delete updateData.monthlyDues
  // AUD-1-03: the edit form pre-fills from safeDecrypt; never write the
  // "[decryption error]" placeholder over an unreadable stored value.
  for (const key of omittedKeys) delete (updateData as Record<string, unknown>)[key]
  encryptFamilyFields(updateData)

  // Optimistic concurrency: see transaction.ts::updateTransaction.
  const seenAt = parseOptimisticUpdatedAt(formData)
  let result
  try {
    // Audit row commits with the update; a stale-version write (count 0) writes none.
    result = await prisma.$transaction(async (tx) => {
      const res = await tx.family.updateMany({
        where: seenAt ? { id, updatedAt: seenAt } : { id },
        data: updateData,
      })
      if (res.count > 0) await logAuditGuardedTx(tx, gate.actor, "FAMILY_UPDATED", "Family", id, { monthlyDues: updateData.monthlyDues, noGreetings: updateData.noGreetings })
      return res
    })
  } catch (e: unknown) {
    const audited = auditTxErrorResult(e, "updateFamily", "Another change was in progress. Please try again.")
    if (audited) return audited
    const msg = e instanceof Error ? e.message : ""
    if (msg.includes("Unique constraint") && msg.includes("memberNo"))
      return { error: "Member number already in use" }
    if (msg.includes("Unique constraint"))
      return { error: "A family with this name already exists" }
    throw e
  }
  if (result.count === 0) {
    return {
      error: "This family was changed by someone else since you opened it. Reload the page and reapply your edit.",
    }
  }

  revalidatePath("/families")
  revalidatePath(`/families/${id}`)
  redirect(`/families/${id}`)
}

/** Friendly error when a Restrict foreign key (P2003) blocks a family delete. */
const LINKED_RECORDS_ERROR = "Cannot delete — other records still reference this family. Archive it instead."
const WRITE_CONFLICT_ERROR = "Another change to this family was saved at the same time. Nothing was changed — please try again."

/**
 * Permanently delete a family (ADMIN only), allowed only for a family archived
 * past the retention floor with no linked transactions or active members.
 * Member clearances cascade with it and are each audited as CLEARANCE_REMOVED,
 * in the same transaction as the delete. Its fundraiser entries are kept for
 * the fundraiser ledger: unlinked from the family with the family's name
 * copied onto them (`unlinkFundraiserEntriesTx`). Any remaining Restrict FK
 * failure (P2003) maps to a friendly error, and a P2034 write conflict to a
 * retryable one.
 * @param id Family.id
 */
export async function deleteFamily(id: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  const target = await prisma.family.findUnique({ where: { id }, select: { id: true } })
  if (!target) return { error: "Not found" }

  const actor = gate.actor
  let blocked: { error: string } | null
  try {
    blocked = await prisma.$transaction(async (tx): Promise<{ error: string } | null> => {
      // Lock the family, then its members in id order (archiveFamily's order, so
      // the two can't deadlock), before any check. Each racing write then either
      // committed first — and the checks below see it — or waits until we
      // commit: an unarchive (UPDATE Family/Person), a new linked transaction
      // (its FK takes KEY SHARE on the family row), or a new clearance
      // (upsertClearance takes FOR SHARE on the person row).
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      const locked = await tx.$queryRaw<{ archivedAt: Date | null; name: string }[]>`
        SELECT "archivedAt", name FROM "Family" WHERE id = ${id} FOR UPDATE`
      if (locked.length === 0) return { error: "Not found" }
      // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
      await tx.$queryRaw`SELECT id FROM "Person" WHERE "familyId" = ${id} ORDER BY id FOR UPDATE` // nosemgrep: crm-no-raw-sql

      // Transaction.familyId is SetNull on delete — deleting a family with giving
      // history would silently orphan those rows and break annual statements.
      // Block and steer to archive instead, mirroring deleteAccount.
      // Members' DGR / petty-cash receipt links are SetNull too (same check as deletePerson).
      const linked = await countLinkedGivingTx(tx, { familyId: id })
      if (linked.transactions > 0) {
        return { error: `Cannot delete — ${linked.transactions} transaction(s) linked to this family. Archive it instead.` }
      }
      if (linked.receipts > 0) {
        return { error: `Cannot delete — ${linked.receipts} receipt record(s) linked to members of this family. Archive it instead.` }
      }

      // Person.familyId is onDelete: Cascade — deleting a family with members would
      // silently and permanently destroy every person record. Block and steer
      // to archive, which soft-archives the family and its members together —
      // EXCEPT once the family has sat archived past the 7-year ATO retention floor
      //: the archived-families page then offers permanent deletion, and it
      // must actually work rather than always failing on the members it archived
      // alongside the family. Still block if any member is somehow not archived.
      //
      // The retention floor applies regardless of member count: a family still holds
      // its own encrypted PII (address/suburb/state/postcode/homePhone/notes), so a
      // zero-member family must also be archived and past the floor before hard
      // delete. Previously this guard was nested under `memberCount > 0`, letting a
      // same-day archive+delete of a memberless family destroy PII early.
      const archivedAt = locked[0].archivedAt
      const pastRetention = archivedAt !== null && archivedAt < retentionFloor()
      const memberCount = await tx.person.count({ where: { familyId: id } })
      if (!pastRetention) {
        if (memberCount > 0) {
          return { error: `Cannot delete — ${memberCount} member(s) in this family. Archive it instead.` }
        }
        return { error: "Cannot delete — a family can only be permanently deleted 7 years after it was archived. Archive it instead." }
      }
      // Past the floor: still block if any member somehow remains active (the archive
      // step should have archived them alongside the family).
      const activeMemberCount = await tx.person.count({ where: { familyId: id, archivedAt: null } })
      if (activeMemberCount > 0) {
        return { error: `Cannot delete — ${activeMemberCount} active member(s) in this family. Archive it instead.` }
      }
      // SacramentRecord person/spouse FKs are Restrict: a register entry is a
      // permanent church record, so a member named on one blocks the cascade.
      // Say so, rather than fall into the generic P2003 backstop below.
      const memberFilter = { familyId: id }
      const sacramentCount = await tx.sacramentRecord.count({
        where: { OR: [{ person: memberFilter }, { spouse: memberFilter }] },
      })
      if (sacramentCount > 0) {
        return {
          error: `Cannot delete — ${sacramentCount} sacramental register record(s) name a member of this family. Keep it archived instead.`,
        }
      }

      // Clearances cascade with the members (family -> person -> clearance), so
      // capture them under the member locks and audit each as CLEARANCE_REMOVED
      // in this transaction — a failed audit write rolls the delete back.
      const removedClearances = await tx.personClearance.findMany({
        where: { person: { familyId: id } },
        select: { id: true, type: true, personId: true },
      })
      // FollowUpTask rows cascade too (family-level and per member): capture ids
      // so each removal is audited as FOLLOW_UP_DELETED (cascade) below.
      const removedTasks = await tx.followUpTask.findMany({
        where: { OR: [{ familyId: id }, { person: { familyId: id } }] },
        select: { id: true },
      })
      // FundraiserEntry.familyId is onDelete: Restrict. Keep the entries (and
      // their payments) for the fundraiser ledger: unlink them, keeping the
      // family's name. addEntry share-locks the family row, so none can be
      // added between this and the delete.
      await unlinkFundraiserEntriesTx(tx, id, locked[0].name, actor)
      await tx.family.delete({ where: { id } })
      await logAuditTx(tx, actor, "FAMILY_DELETED", "Family", id)
      await logAuditManyTx(
        tx,
        removedClearances.map((c) => ({
          userId: actor,
          action: "CLEARANCE_REMOVED",
          resourceType: "Person",
          resourceId: c.personId,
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
          metadata: { cascade: true, familyId: id },
        })),
      )
      return null
    })
  } catch (e: unknown) {
    // A failed (guarded) audit write rolled the delete back: say so, rather
    // than let it look like a linked-records error.
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "deleteFamily")
    // A write conflict / deadlock with a concurrent edit rolled the delete back:
    // nothing changed, so the admin can simply retry.
    if (isP2034(e)) return { error: WRITE_CONFLICT_ERROR }
    // Backstop: any Restrict FK still referencing the family fails the
    // delete — answer friendly, not a 500.
    if (isP2003(e)) return { error: LINKED_RECORDS_ERROR }
    throw e
  }
  if (blocked) return blocked
  revalidatePath("/families")
  redirect("/families")
}

export async function archiveFamily(id: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  const family = await prisma.family.findUnique({ where: { id }, select: { id: true, archivedAt: true } })
  if (!family) return { error: "Not found" }
  // Re-archiving would move the family timestamp off its members' and break unarchiveFamily's match.
  if (family.archivedAt) return { error: "Family is already archived" }

  // Family + members archive together or not at all — a partial failure
  // must never leave an archived family with still-active members.
  const now = new Date()
  // Members are locked in id order first: bulk WWCC verify takes Person
  // locks in the same order, so the two can't deadlock.
  // The audit row commits with the archive (logAuditTx), so a failed write rolls it back.
  let alreadyArchived = false
  let gone = false
  await prisma.$transaction(async (tx) => {
    // Atomic claim: only one concurrent archive wins; the loser must not overwrite archivedAt.
    const claimed = await tx.family.updateMany({ where: { id, archivedAt: null }, data: { archivedAt: now } })
    if (claimed.count === 0) {
      // Zero rows: already archived, or deleted since the read above — tell them apart.
      gone = !(await tx.family.findUnique({ where: { id }, select: { id: true } }))
      alreadyArchived = !gone
      return
    }
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    await tx.$queryRaw`SELECT id FROM "Person" WHERE "familyId" = ${id} ORDER BY id FOR UPDATE`
    // Only active members: a member archived on their own is not marked, so unarchiveFamily
    // can tell them apart from members archived with the family (explicit marker, not timestamp equality).
    await tx.person.updateMany({
      where: { familyId: id, archivedAt: null },
      data: { archivedAt: now, archivedWithFamilyAt: now },
    })
    await logAuditTx(tx, gate.actor, "FAMILY_ARCHIVED", "Family", id)
  })
  if (gone) return { error: "Not found" }
  if (alreadyArchived) return { error: "Family is already archived" }
  revalidatePath("/families")
  // parity with updateFamily, which revalidates both the list and the
  // detail page — a tab open on /families/[id] otherwise keeps showing
  // pre-archive state until an unrelated mutation revalidates it.
  revalidatePath(`/families/${id}`)
  redirect("/families")
}

export async function unarchiveFamily(id: number): Promise<ActionResult> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate

  // Atomic with members — same rationale as archiveFamily.
  let gone = false
  await prisma.$transaction(async (tx) => {
    // Lock the family row and read archivedAt under the lock: a concurrent unarchive/archive
    // cycle can't change the timestamp between this read and the member restore below.
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    const locked = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
      SELECT "archivedAt" FROM "Family" WHERE id = ${id} FOR UPDATE`
    if (locked.length === 0) {
      gone = true
      return
    }
    const archivedAt = locked[0].archivedAt
    await tx.family.update({ where: { id }, data: { archivedAt: null } })
    // Restore only members carrying the marker (set by archiveFamily). Individually
    // archived members stay archived. A family that was not archived has nothing to restore.
    if (archivedAt) {
      await tx.person.updateMany({
        where: { familyId: id, archivedWithFamilyAt: { not: null } },
        data: { archivedAt: null, archivedWithFamilyAt: null },
      })
    }
    await logAuditTx(tx, gate.actor, "FAMILY_UNARCHIVED", "Family", id)
  })
  if (gone) return { error: "Not found" }
  revalidatePath("/families")
  revalidatePath("/families/archived")
  // same parity gap as archiveFamily above.
  revalidatePath(`/families/${id}`)
}

export type MergePreview = {
  source: { id: number; name: string; memberNo: string | null }
  target: { id: number; name: string; memberNo: string | null }
  peopleCount: number
  transactionCount: number
  /** Source fundraiser entries; the merge moves or folds them into the target (see planFundraiserReassign). */
  fundraiserEntryCount: number
  /** Of those, entries that cannot join the target's entry (different price or over the cap): kept as separate, unlinked rows. */
  fundraiserEntriesKeptSeparate: number
  conflicts: string[]
  /** Source details NOT carried to the target (both set and different, or never moved); blanks are filled and notes appended. */
  droppedFields: string[]
  /** Active "head" members of the source when the target already has an active head: the merged family would have two heads. Empty otherwise. */
  duplicateHeads: string[]
}

const ARCHIVED_MERGE_ERROR = "Archived families can't be merged — unarchive first."

/** Friendly error when a Restrict foreign key (P2003) still blocks deleting the merged source. */
const MERGE_LINKED_ERROR = "Merge failed — other records still reference the source family. Please re-run preview."

class ArchivedDuringMerge extends Error {}
class PendingDuringMerge extends Error {}

/** Friendly error when a self-update was submitted for the source family after the merge preview. */
const PENDING_DURING_MERGE_ERROR = "A self-update was submitted for the source family while merging — review or reject it, then merge again."

/**
 * Validate a merge of `sourceId` into `targetId` and summarise it: archived or
 * missing families return an error; person-name clashes and pending
 * self-update submissions are returned as conflicts. The source's fundraiser
 * entries are counted for the summary (the merge re-homes them).
 * @param sourceId family to merge away (deleted)
 * @param targetId surviving family
 * @returns the preview, or an error
 */
async function _previewMergeCore(
  sourceId: number,
  targetId: number
): Promise<MergePreview | { error: string }> {
  if (sourceId === targetId) return { error: "Source and target must be different families." }

  const select = {
    id: true, name: true, memberNo: true, archivedAt: true,
    address: true, suburb: true, suburbHash: true, state: true, postcode: true, homePhone: true,
    notes: true, intakeNotes: true, joinedDate: true, marriageDate: true, monthlyDues: true, status: true,
  } as const
  const [sourceRow, targetRow] = await Promise.all([
    prisma.family.findUnique({ where: { id: sourceId }, select }),
    prisma.family.findUnique({ where: { id: targetId }, select }),
  ])
  if (!sourceRow || !targetRow) return { error: "Family not found." }
  // deleting an archived source would bypass the retention floor that
  // deleteFamily enforces, and merging into an archived target attaches active
  // people/giving to a soft-deleted family. Unarchive first.
  if (sourceRow.archivedAt || targetRow.archivedAt) return { error: ARCHIVED_MERGE_ERROR }
  const source = { id: sourceRow.id, name: sourceRow.name, memberNo: sourceRow.memberNo }
  const target = { id: targetRow.id, name: targetRow.name, memberNo: targetRow.memberNo }

  const [sourcePeople, targetPeople, transactionCount, pendingSubmissions, fundraiserEntries] = await Promise.all([
    // Include archived people on BOTH sides: the merge moves every source Person
    // (archived or not) into the target, and Person(familyId,firstName,lastName)
    // is a plain (non-partial) unique that blocks a name collision against an
    // archived target member too. Filtering `archivedAt: null` here reported zero
    // conflicts for a merge that then failed on P2002 and got mislabeled as a
    // transient concurrency error, permanently stuck.
    prisma.person.findMany({ where: { familyId: sourceId }, select: { firstName: true, lastName: true, role: true, archivedAt: true } }),
    prisma.person.findMany({ where: { familyId: targetId }, select: { firstName: true, lastName: true, role: true, archivedAt: true } }),
    prisma.transaction.count({ where: { familyId: sourceId } }),
    // Deleting the source family cascade-deletes its FamilyUpdateInvite /
    // FamilyUpdateSubmission rows. Block the merge while a self-update awaits
    // review so it isn't silently lost — admin must approve/reject first.
    prisma.familyUpdateSubmission.count({ where: { familyId: sourceId, status: "PENDING" } }),
    // Both families' entries, to plan the fundraiser move (planFundraiserReassign).
    prisma.fundraiserEntry.findMany({
      where: { familyId: { in: [sourceId, targetId] } },
      select: { id: true, fundraiserId: true, familyId: true, quantity: true, unitPrice: true, delivery: true },
    }),
  ])
  const fundraiserPlan = countReassignSteps(planFundraiserReassign(fundraiserEntries, sourceId, targetId))

  const targetNames = new Set(targetPeople.map((p) => `${p.firstName} ${p.lastName}`))
  const conflicts = sourcePeople
    .filter((p) => targetNames.has(`${p.firstName} ${p.lastName}`))
    .map((p) => `${p.firstName} ${p.lastName}`)
  if (pendingSubmissions > 0) {
    conflicts.push(
      `${pendingSubmissions} pending self-update submission${pendingSubmissions === 1 ? "" : "s"} on the source family — review or reject before merging`
    )
  }

  const { dropped: droppedFields } = planFamilyMergeFill(sourceRow, targetRow)

  // The merged family would have two heads when both sides have an active one.
  /** True for a non-archived person whose family role is HEAD. */
  const isActiveHead = (p: { role: string; archivedAt: Date | null }) => p.role === "HEAD" && !p.archivedAt
  const duplicateHeads = targetPeople.some(isActiveHead)
    ? sourcePeople.filter(isActiveHead).map((p) => `${p.firstName} ${p.lastName}`)
    : []

  return { source, target, peopleCount: sourcePeople.length, transactionCount, droppedFields, duplicateHeads,
    fundraiserEntryCount: fundraiserPlan.moved + fundraiserPlan.folded + fundraiserPlan.unlinked,
    fundraiserEntriesKeptSeparate: fundraiserPlan.unlinked,
    conflicts,
  }
}

export async function previewMerge(
  sourceId: number,
  targetId: number
): Promise<MergePreview | { error: string }> {
  const gate = await requireRoleOnly(isAdmin)
  if ("error" in gate) return gate
  return _previewMergeCore(sourceId, targetId)
}

/**
 * Merge `sourceId` into `targetId` (ADMIN only): move people, giving,
 * membership applications, self-update history and fundraiser entries
 * (moved, folded into the target's entry, or unlinked with the source name:
 * see `reassignFundraiserEntriesTx`), then delete the source. The source name
 * kept on unlinked entries is read under the family row lock. A P2003 on the
 * delete maps to a friendly error; a P2034 write conflict to a retryable one.
 * @param sourceId family to merge away
 * @param targetId surviving family
 * @param demoteSourceHeads when true and the target already has an active head, the source's active heads become "Other" so the merged family keeps one head
 * @returns success, an error, or person-name conflicts
 */
export async function mergeFamilies(
  sourceId: number,
  targetId: number,
  demoteSourceHeads = false
): Promise<{ success?: true; error?: string; conflicts?: string[]; fundraiser?: FundraiserReassignCounts }> {
  const gate = await requireRole(isAdmin)
  if ("error" in gate) return gate
  const { session } = gate
  if (sourceId === targetId) return { error: "Source and target must be different families." }

  const preview = await _previewMergeCore(sourceId, targetId)
  if ("error" in preview) return { error: preview.error }
  if (preview.conflicts.length > 0) return { conflicts: preview.conflicts }

  const actor = gate.actor
  let fundraiser: FundraiserReassignResult = { moved: 0, folded: 0, unlinked: 0, foldedEntryIds: [] }
  let sourceName = preview.source.name
  let demotedHeads = 0
  try {
    await prisma.$transaction(async (tx) => {
      // Submission advisory locks first, before any row lock (same order as submitFamilyUpdate,
      // which locks before claiming the invite row this merge reparents below): a self-update
      // submitted after the preview cannot leave two PENDING rows on the target.
      if ((await lockMergeSubmissions(tx, sourceId, targetId)) > 0) throw new PendingDuringMerge()
      // re-check archival inside the tx. The no-op UPDATE row-locks both
      // families, so a concurrent archiveFamily waits for this merge to commit
      // instead of racing it; count < 2 means one was archived after preview.
      const live = await tx.family.updateMany({
        where: { id: { in: [sourceId, targetId] }, archivedAt: null },
        data: { archivedAt: null },
      })
      if (live.count !== 2) throw new ArchivedDuringMerge()
      // Optional: keep a single head. Re-check the target head inside the tx (it may have changed since preview).
      if (demoteSourceHeads === true && (await tx.person.count({ where: { familyId: targetId, role: "HEAD", archivedAt: null } })) > 0) {
        const demoted = await tx.person.updateMany({
          where: { familyId: sourceId, role: "HEAD", archivedAt: null },
          data: { role: "OTHER" },
        })
        demotedHeads = demoted.count
      }
      await tx.person.updateMany({ where: { familyId: sourceId }, data: { familyId: targetId } })
      await tx.transaction.updateMany({ where: { familyId: sourceId }, data: { familyId: targetId } })
      // MembershipApplication.linkedFamilyId is SetNull on delete — deleting the
      // source without relinking wouldn't fail the FK, but it would silently
      // orphan any membership application that pointed at it.
      await tx.membershipApplication.updateMany({ where: { linkedFamilyId: sourceId }, data: { linkedFamilyId: targetId } })
      await tx.sundaySchoolRegistration.updateMany({ where: { linkedFamilyId: sourceId }, data: { linkedFamilyId: targetId } })
      // FamilyUpdateInvite + FamilyUpdateSubmission are onDelete: Cascade on
      // familyId — deleting the source would silently destroy any still-live
      // invite and the entire approved/rejected self-update audit trail. Reparent
      // them to the surviving family instead. Preview already blocks the
      // merge while a PENDING submission awaits review, so only settled
      // history is moved here.
      await tx.familyUpdateInvite.updateMany({ where: { familyId: sourceId }, data: { familyId: targetId } })
      await tx.familyUpdateSubmission.updateMany({ where: { familyId: sourceId }, data: { familyId: targetId } })
      // FollowUpTask.familyId is onDelete: Cascade: re-home family-level pastoral
      // follow-ups so the delete doesn't silently destroy them.
      const rehomedTasks = await tx.followUpTask.findMany({ where: { familyId: sourceId }, select: { id: true } })
      await tx.followUpTask.updateMany({ where: { familyId: sourceId }, data: { familyId: targetId } })
      await logAuditManyTx(
        tx,
        rehomedTasks.map((t) => ({
          userId: actor,
          action: "FOLLOW_UP_REHOMED",
          resourceType: "FollowUpTask",
          resourceId: t.id,
          metadata: { fromFamilyId: sourceId, toFamilyId: targetId, merge: true },
        })),
      )
      // FundraiserEntry.familyId is onDelete: Restrict: re-home the source's
      // entries under the family row locks taken above, so the delete succeeds.
      // Read the name under the row lock taken above, so a rename after the
      // preview is what lands on unlinked entries (as deleteFamily does).
      const source = await tx.family.findUniqueOrThrow({ where: { id: sourceId } })
      sourceName = source.name
      // AUD-5-03: carry the source's own details onto the target before it is deleted.
      const targetRow = await tx.family.findUniqueOrThrow({ where: { id: targetId } })
      const { patch: fillPatch } = planFamilyMergeFill(source, targetRow)
      if (Object.keys(fillPatch).length > 0) await tx.family.update({ where: { id: targetId }, data: fillPatch as never })
      fundraiser = await reassignFundraiserEntriesTx(tx, sourceId, targetId, sourceName, actor)
      await tx.family.delete({ where: { id: sourceId } })
      // Audit commits with the merge (no family name: the audit log is never purged and holds no PII).
      await logAuditTx(tx, actor, "FAMILY_MERGED", "Family", targetId, {
        sourceId,
        demotedHeads,
        // #1253: whether the source's opt-out was carried onto the surviving family.
        noGreetingsCarried: fillPatch.noGreetings === true,
        fundraiserEntries: { moved: fundraiser.moved, folded: fundraiser.folded, unlinked: fundraiser.unlinked },
      })
    })
  } catch (e: unknown) {
    if (e instanceof ArchivedDuringMerge) return { error: ARCHIVED_MERGE_ERROR }
    if (e instanceof PendingDuringMerge) return { error: PENDING_DURING_MERGE_ERROR }
    // A failed (guarded) audit write rolled the merge back; never report it as a P2003.
    if (e instanceof AuditWriteError) return auditWriteFailedResult(e, "mergeFamilies")
    // A write conflict / deadlock rolled the merge back; safe to retry.
    if (isP2034(e)) return { error: WRITE_CONFLICT_ERROR }
    if (isP2003(e)) return { error: MERGE_LINKED_ERROR }
    if (typeof e === "object" && e !== null && "code" in e && (e as { code: string }).code === "P2002") {
      return { conflicts: ["Merge failed: a duplicate person name was added concurrently. Please re-run preview."] }
    }
    throw e
  }

  // A fold changed the target entry's amount: expire its open card checkouts
  // (incl. ones moved from the source entry) so a session priced for the old
  // amount cannot still be paid. Best-effort, after commit, like
  // updateEntryQuantity; never throws.
  for (const entryId of fundraiser.foldedEntryIds) await expireOpenFundraiserCheckouts(entryId)
  const counts: FundraiserReassignCounts = { moved: fundraiser.moved, folded: fundraiser.folded, unlinked: fundraiser.unlinked }

  revalidatePath("/families")
  // a tab open on either the source or target family detail page keeps
  // showing pre-merge members/giving until an unrelated mutation revalidates
  // it — revalidate both (source now 404s, which is fine — revalidatePath on
  // a since-deleted route is a no-op cache clear).
  revalidatePath(`/families/${targetId}`)
  revalidatePath(`/families/${sourceId}`)
  return { success: true, fundraiser: counts }
}
