"use server"

import { revalidatePath } from "next/cache"
import { headers } from "next/headers"
import { z } from "zod"
import type { Session } from "next-auth"
import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"
import { actorId } from "@/lib/actor"
import { canEdit } from "@/lib/roleGuard"
import { encrypt, decrypt, hmacEmail, hmacMobile } from "@/lib/crypto"
import { encryptFamilyFields } from "@/lib/familyFields"
import { encryptPersonFields } from "@/lib/personFields"
import { verifyTurnstile } from "@/lib/turnstile"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { rateLimit } from "@/lib/rateLimit"
import { resolveClientIp } from "@/lib/clientIp"
import { logAuditGuardedTx, auditTxErrorResult } from "@/lib/auditGuard"
import { isP2002 } from "@/lib/validation"
import { resolveMergedRole } from "@/lib/membershipMerge"
import { lockLiveClass } from "@/lib/sundaySchoolYearLock"
import { enrolmentLockKey } from "@/lib/sundaySchoolEnrolmentLock"
import { firstIssueMessage } from "@/lib/membership"
import { featureGuard } from "@/lib/featureFlags"
import { guardedAction, pgIdArg } from "@/lib/guardedAction"
import { PUBLIC_FEATURE_OFF_MESSAGE } from "@/lib/features"
import { sydneyToday } from "@/lib/dates"
import { currentSchoolYear } from "@/lib/sundaySchool"
import {
  MAX_REGISTRATION_CHILDREN, personNameKey, sundaySchoolRegistrationSchema, type SundaySchoolRegistrationPayload,
} from "@/lib/sundaySchoolRegistrationSchema"
import { encryptRegistrationPayload, readRegistrationPayload, buildChildNotes, buildChildHealthNotes } from "@/lib/sundaySchoolRegistration"
import type { Prisma } from "@/lib/generated/prisma/client"
import type { FamilyRole } from "@/lib/generated/prisma/enums"
import type { ActionResultWithSuccess } from "./types"

const ENTITY = "SundaySchoolRegistration"

/** Thrown inside the approval transaction when the atomic PENDING→APPROVED claim matches 0 rows. */
class AlreadyReviewedError extends Error {}
/** Thrown when a merge targets a soft-archived family. */
class ArchivedFamilyError extends Error {}
/** Thrown when an adult already in the target family shares a child's name (Person is unique per family + name). */
class NameClashError extends Error {}
/** Thrown when a chosen class is gone, archived, in a locked school year, or not in the current year. */
class ClassUnavailableError extends Error {}
/** Thrown when the target family no longer exists. */
class TargetFamilyMissingError extends Error {}
/** Thrown when an archived person in the target family already holds a submitted name (Person is unique per family + name, archived rows included). */
class ArchivedNameError extends Error {}
/** Thrown when a submitted child matches an existing child by name but the stored date of birth differs. */
class ChildIdentityError extends Error {}
/** Thrown when appending the registration details would push a matched person's notes past the edit-form limit. */
class NotesTooLongError extends Error {}

// Mirror the person edit form's limits (person.ts PersonSchema): a longer note would block every later edit.
const NOTES_MAX = 2000
const PASTORAL_NOTES_MAX = 5000

type SubmitResult = ActionResultWithSuccess | { error: string; field: string }
const submitInputArg = z.object({ payload: z.unknown(), turnstileToken: z.string().max(4096).optional(), website: z.string().max(500).optional() })
type SubmitInput = z.infer<typeof submitInputArg>

/**
 * Public parent registration submit: honeypot → in-memory per-IP throttle → feature check
 * (generic wording) → validation → Turnstile → per-IP and per-email DB quotas. Creates a
 * PENDING row only; no Person, family or enrolment exists until staff approve.
 */
export async function submitSundaySchoolRegistration(rawInput: SubmitInput): Promise<SubmitResult> {
  return guardedAction({ guard: "public", args: z.tuple([submitInputArg]) }, [rawInput], async (_ctx, [input]): Promise<SubmitResult> => {
    if (input.website && input.website.trim().length > 0) return { error: "Submission failed" }

    const { ip, key: rateKey } = resolveClientIp(await headers())
    if (!rateLimit(`ssreg:pre:${rateKey}`, 30, 60_000)) return { error: "Too many submissions. Please try again later." }
    if (await featureGuard("sundaySchoolRegistration")) return { error: PUBLIC_FEATURE_OFF_MESSAGE }

    const parsed = sundaySchoolRegistrationSchema.safeParse(input.payload)
    if (!parsed.success) return firstIssueMessage(parsed.error)

    if (!(await verifyTurnstile(input.turnstileToken, ip))) return { error: "Verification failed. Please try again." }

    const p = parsed.data
    const email = p.parent.email.toLowerCase()
    // Keyed on the blind index so the parent's address is not stored in plain text in RateLimit.
    if (!(await dbRateLimit(`ssreg:ip:${rateKey}`, 10, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }
    if (!(await dbRateLimit(`ssreg:email:${hmacEmail(email)}`, 3, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }

    await prisma.sundaySchoolRegistration.create({
      data: {
        payload: encryptRegistrationPayload(p),
        parentName: `${p.parent.firstName} ${p.parent.lastName}`,
        childCount: p.children.length,
        email: encrypt(p.parent.email),
        emailHash: hmacEmail(p.parent.email),
        mobile: encrypt(p.parent.mobile),
        mobileHash: hmacMobile(p.parent.mobile),
      },
    })
    return { success: "Thank you — your registration has been received. The Sunday School team will be in touch." }
  })
}

export type RegistrationMatch = { familyId: number; familyName: string; reason: "email" | "mobile" | "surname"; memberCount: number }

/** Existing families that may already hold this parent. Staff only; Sunday School parent registration must be on. */
export async function findRegistrationMatches(registrationId: number): Promise<RegistrationMatch[]> {
  // Exported from a "use server" module → directly callable, so it is gated like the review page.
  return guardedAction(
    { guard: canEdit, feature: "sundaySchoolRegistration", denied: [] as RegistrationMatch[], args: z.tuple([pgIdArg]) },
    [registrationId],
    async (_ctx, [id]) => matchesImpl(id),
  )
}

async function matchesImpl(registrationId: number): Promise<RegistrationMatch[]> {
  const reg = await prisma.sundaySchoolRegistration.findUnique({
    where: { id: registrationId },
    select: { emailHash: true, mobileHash: true, parentName: true, payload: true },
  })
  if (!reg) return []

  const out: RegistrationMatch[] = []
  const seen = new Set<number>()
  const sel = { familyId: true, family: { select: { name: true, _count: { select: { people: { where: { archivedAt: null } } } } } } } as const
  type Hit = { familyId: number; family: { name: string; _count: { people: number } } }
  const push = (h: Hit, reason: RegistrationMatch["reason"]) => {
    if (seen.has(h.familyId)) return
    seen.add(h.familyId)
    out.push({ familyId: h.familyId, familyName: h.family.name, reason, memberCount: h.family._count.people })
  }
  if (reg.emailHash) for (const h of await prisma.person.findMany({ where: { emailHash: reg.emailHash, archivedAt: null, family: { archivedAt: null } }, select: sel })) push(h, "email")
  if (reg.mobileHash) for (const h of await prisma.person.findMany({ where: { mobileHash: reg.mobileHash, archivedAt: null, family: { archivedAt: null } }, select: sel })) push(h, "mobile")
  const surname = registrationSurname(reg.payload, reg.parentName)
  if (surname) for (const h of await prisma.person.findMany({ where: { lastName: { equals: surname, mode: "insensitive" }, archivedAt: null, family: { archivedAt: null } }, select: sel, orderBy: { id: "asc" }, take: 10 })) push(h, "surname")
  return out.slice(0, 10)
}

/**
 * Surname to match families on: the submitted `parent.lastName`, so "Mary Jane Smith" matches Smith and
 * "Ana de Silva" matches de Silva. An unreadable payload falls back to everything after the first token of
 * the display name.
 * @param payload stored encrypted payload
 * @param parentName plaintext "first last" display name
 */
function registrationSurname(payload: unknown, parentName: string): string {
  try {
    return readRegistrationPayload(payload as string).parent.lastName.trim()
  } catch {
    return parentName.trim().split(/\s+/).slice(1).join(" ")
  }
}

const placementArg = z.object({
  childIndex: z.number().int().min(0).max(MAX_REGISTRATION_CHILDREN - 1),
  classId: pgIdArg.nullable(),
})
const approveOptsArg = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("create") }),
  z.object({ mode: z.literal("merge"), familyId: pgIdArg }),
])
type Placement = z.infer<typeof placementArg>
type ApproveOpts = z.infer<typeof approveOptsArg>

type ExistingPerson = {
  id: number; firstName: string; lastName: string; role: FamilyRole; archivedAt: Date | null
  notes?: string | null; pastoralNotes?: string | null; dateOfBirth?: string | null
  emergencyContactName?: string | null; emergencyContactPhone?: string | null
}
const personKey = personNameKey

// Family.name is unique: disambiguate a same-surname family with the parent's first name, then a counter.
async function uniqueFamilyName(tx: Prisma.TransactionClient, surname: string, firstName: string): Promise<string> {
  for (const name of [surname, `${firstName} ${surname}`]) {
    if (!(await tx.family.findFirst({ where: { name }, select: { id: true } }))) return name
  }
  for (let n = 2; ; n++) {
    const name = `${surname} (${n})`
    if (!(await tx.family.findFirst({ where: { name }, select: { id: true } }))) return name
  }
}

function parentData(familyId: number, p: SundaySchoolRegistrationPayload, role: FamilyRole) {
  const data: Record<string, unknown> = {
    familyId, firstName: p.parent.firstName, lastName: p.parent.lastName, role,
    // Not a member just because they registered a child: staff reclassify if they join.
    classification: "VISITOR", email: p.parent.email, mobile: p.parent.mobile,
    // The form collects no email-marketing consent: do not inherit the column default of true.
    emailConsent: false,
  }
  if (p.notes) data.notes = p.notes
  encryptPersonFields(data)
  return data
}

function childData(familyId: number, p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]) {
  const data: Record<string, unknown> = {
    familyId, firstName: c.firstName, lastName: c.lastName, role: "CHILD", classification: "STUDENT",
    dateOfBirth: c.dateOfBirth, notes: buildChildNotes(p, c),
    emergencyContactName: p.emergencyContact.name, emergencyContactPhone: p.emergencyContact.phone,
  }
  if (c.gender) data.gender = c.gender
  // Health data goes to the role-gated pastoral field, not the general notes every viewer can read.
  const health = buildChildHealthNotes(c)
  if (health) data.pastoralNotes = health
  encryptPersonFields(data)
  return data
}

/**
 * Decrypted `existing` note followed by `addition`, a blank line between, so earlier notes are kept.
 * @param existing stored (encrypted) note, or null
 * @param addition plaintext to append
 * @param max edit-form limit for the field; longer throws NotesTooLongError
 */
function appendNote(existing: string | null | undefined, addition: string, max: number): string {
  const prior = existing ? decrypt(existing).trim() : ""
  const merged = prior ? `${prior}\n\n${addition}` : addition
  if (merged.length > max) throw new NotesTooLongError()
  return merged
}

/**
 * Date-only (YYYY-MM-DD) form of a stored date of birth. Person edits accept any parseable date string, so a
 * stored value may be a timestamp; its leading calendar date is what the person form wrote and shows.
 * @param v decrypted stored date of birth
 * @returns the YYYY-MM-DD date, or `v` unchanged when it has no recognisable date
 */
function dateOnly(v: string): string {
  const lead = /^\d{4}-\d{2}-\d{2}/.exec(v.trim())
  if (lead) return lead[0]
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? v : d.toISOString().slice(0, 10)
}

/** Case- and spacing-insensitive name key, for comparing an emergency contact name. */
const contactNameKey = (v: string) => v.trim().replaceAll(/\s+/g, " ").toLowerCase()
/** Digits-only phone key, so "0400 000 001" and "0400000001" compare equal. */
const contactPhoneKey = (v: string) => v.replaceAll(/\D/g, "")

/**
 * Emergency-contact fields to fill on a matched child. Both empty: take the submitted contact. One empty: fill
 * it only when the stored half matches the submitted contact, so one person's phone is never attached to
 * another person's name. Both set: keep them.
 * @param e the matched existing child (fields encrypted)
 * @param contact the submitted emergency contact
 */
function emergencyContactFill(e: ExistingPerson, contact: SundaySchoolRegistrationPayload["emergencyContact"]): Record<string, string> {
  const name = e.emergencyContactName ? decrypt(e.emergencyContactName) : null
  const phone = e.emergencyContactPhone ? decrypt(e.emergencyContactPhone) : null
  if (!name && !phone) return { emergencyContactName: contact.name, emergencyContactPhone: contact.phone }
  if (!name && phone && contactPhoneKey(phone) === contactPhoneKey(contact.phone)) return { emergencyContactName: contact.name }
  if (!phone && name && contactNameKey(name) === contactNameKey(contact.name)) return { emergencyContactPhone: contact.phone }
  return {}
}

/**
 * Update data for a child already in the family: the registration's grade/photo line and health notes are
 * appended (never replace), date of birth fills only an empty field, and the emergency contact follows
 * {@link emergencyContactFill}. A stored date of birth on a different day means a different child with the
 * same name, so approval stops instead of merging them.
 * @param e the matched existing child
 * @param p the registration payload
 * @param c the submitted child
 */
function matchedChildData(e: ExistingPerson, p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]) {
  const storedDob = e.dateOfBirth ? decrypt(e.dateOfBirth) : null
  if (storedDob && dateOnly(storedDob) !== c.dateOfBirth) throw new ChildIdentityError()
  const data: Record<string, unknown> = { notes: appendNote(e.notes, buildChildNotes(p, c), NOTES_MAX) }
  const health = buildChildHealthNotes(c)
  if (health) data.pastoralNotes = appendNote(e.pastoralNotes, health, PASTORAL_NOTES_MAX)
  if (!storedDob) data.dateOfBirth = c.dateOfBirth
  Object.assign(data, emergencyContactFill(e, p.emergencyContact))
  encryptPersonFields(data)
  return data
}

/**
 * Inside the approval transaction: claim PENDING→APPROVED, create or merge the family,
 * add the parent and children that don't already exist, enrol the placed children.
 * @returns the family id, and the names of existing children the registration updated
 */
async function runApproval(
  tx: Prisma.TransactionClient, id: number, reviewerId: number, opts: ApproveOpts,
  p: SundaySchoolRegistrationPayload, placements: Placement[],
): Promise<{ familyId: number; updatedChildren: string[] }> {
  // The status read outside the transaction can race another reviewer; the guarded
  // updateMany matches 0 rows for the loser, which aborts before any write.
  const claimed = await tx.sundaySchoolRegistration.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "APPROVED", reviewedById: reviewerId, reviewedAt: new Date() },
  })
  if (claimed.count === 0) throw new AlreadyReviewedError()

  let familyId: number
  let activeRoles: FamilyRole[] = []
  if (opts.mode === "create") {
    const name = await uniqueFamilyName(tx, p.parent.lastName.trim(), p.parent.firstName.trim())
    const famData: Record<string, unknown> = { name, joinedDate: sydneyToday() }
    encryptFamilyFields(famData as never)
    familyId = (await tx.family.create({ data: famData as never, select: { id: true } })).id
  } else {
    familyId = opts.familyId
    // Row lock: two approvals merging into one family must not both insert the same member.
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    await tx.$queryRaw`SELECT id FROM "Family" WHERE id = ${familyId} FOR UPDATE` // nosemgrep: crm-no-raw-sql
    const fam = await tx.family.findUnique({ where: { id: familyId }, select: { archivedAt: true } })
    if (!fam) throw new TargetFamilyMissingError()
    if (fam.archivedAt) throw new ArchivedFamilyError()
  }

  // Person is unique per family + name, archived rows included. Active people count as "already present";
  // an archived namesake cannot be reused or duplicated, so it gets its own error instead of a P2002 retry loop.
  const existing: ExistingPerson[] = await tx.person.findMany({
    where: { familyId },
    select: {
      id: true, firstName: true, lastName: true, role: true, archivedAt: true,
      notes: true, pastoralNotes: true, dateOfBirth: true, emergencyContactName: true, emergencyContactPhone: true,
    },
  })
  const active = existing.filter((e) => e.archivedAt === null)
  activeRoles = active.map((e) => e.role)
  // A child only matches an existing CHILD: an adult who shares the child's name must not be enrolled.
  const childByKey = new Map(active.filter((e) => e.role === "CHILD").map((e) => [personKey(e.firstName, e.lastName), e]))
  const adultByKey = new Map(active.filter((e) => e.role !== "CHILD").map((e) => [personKey(e.firstName, e.lastName), e]))
  const archivedKeys = new Set(existing.filter((e) => e.archivedAt !== null).map((e) => personKey(e.firstName, e.lastName)))

  const parentKey = personKey(p.parent.firstName, p.parent.lastName)
  if (childByKey.has(parentKey)) throw new NameClashError()
  if (archivedKeys.has(parentKey)) throw new ArchivedNameError()
  const existingParent = adultByKey.get(parentKey)
  if (!existingParent) {
    const role = resolveMergedRole("HEAD", activeRoles)
    await tx.person.create({ data: parentData(familyId, p, role) as never })
  } else if (p.notes) {
    // Keep the parent's message: it would otherwise reach no Person record once the payload is purged.
    const data: Record<string, unknown> = { notes: appendNote(existingParent.notes, `Sunday School registration note: ${p.notes}`, NOTES_MAX) }
    encryptPersonFields(data)
    await tx.person.update({ where: { id: existingParent.id }, data: data as never })
  }
  // The schema already rejects two submitted people with one name, so each key here is one distinct child.
  const childIds: number[] = []
  const updatedChildren: string[] = []
  for (const c of p.children) {
    const key = personKey(c.firstName, c.lastName)
    const match = childByKey.get(key)
    if (!match && adultByKey.has(key)) throw new NameClashError()
    if (!match && archivedKeys.has(key)) throw new ArchivedNameError()
    if (match) {
      await tx.person.update({ where: { id: match.id }, data: matchedChildData(match, p, c) as never })
      childIds.push(match.id)
      updatedChildren.push(`${match.firstName} ${match.lastName}`)
    } else {
      childIds.push((await tx.person.create({ data: childData(familyId, p, c) as never, select: { id: true } })).id)
    }
  }

  const placed = placements.filter((x): x is { childIndex: number; classId: number } => x.classId !== null)
  // Same locks as enrolChildren: FOR SHARE on each live class row (a concurrent archive waits) plus the
  // year's shared advisory lock and lock-row check, all inside this transaction. Sorted to avoid deadlocks.
  for (const classId of [...new Set(placed.map((x) => x.classId))].sort((x, y) => x - y)) {
    if ((await lockLiveClass(tx, classId)) !== "ok") throw new ClassUnavailableError()
  }
  if (placed.length) {
    const classes = await tx.sundaySchoolClass.findMany({ where: { id: { in: placed.map((x) => x.classId) } }, select: { id: true, year: true } })
    const yearOf = new Map(classes.map((c) => [c.id, c.year]))
    const thisYear = currentSchoolYear()
    // The review page offers only current-year classes: a crafted call must not enrol into another open year.
    if (placed.some((x) => yearOf.get(x.classId) !== thisYear)) throw new ClassUnavailableError()
    // Same per-(child, year) locks as enrolChildren, in the same order after the class locks: an advisory lock
    // (a FIRST enrolment has no row to lock yet), sorted to avoid deadlocks, then the existing enrolment rows,
    // so a concurrent enrol or move cannot change a placement between the read below and the write.
    const placedIds = [...new Set(placed.map((x) => childIds[x.childIndex]))].sort((a, b) => a - b)
    for (const personId of placedIds) {
      // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${enrolmentLockKey(personId, thisYear)}::bigint)` // nosemgrep: crm-no-raw-sql
    }
    // nosemgrep: crm-no-raw-sql — row lock; Prisma has no locking API
    await tx.$queryRaw`SELECT id FROM "SundaySchoolEnrolment" WHERE "personId" = ANY(${placedIds}) AND year = ${thisYear} FOR UPDATE` // nosemgrep: crm-no-raw-sql
    for (const x of placed) {
      const personId = childIds[x.childIndex]
      const key = { personId_year: { personId, year: thisYear } }
      // One class per child per year: placing again moves the child, resetting enrolledAt like enrolChildren
      // so earlier rolls and exams of the old class don't count against the new one.
      const current = await tx.sundaySchoolEnrolment.findUnique({ where: key, select: { classId: true } })
      if (!current) await tx.sundaySchoolEnrolment.create({ data: { classId: x.classId, personId, year: thisYear } })
      else if (current.classId !== x.classId) {
        await tx.sundaySchoolEnrolment.update({ where: key, data: { classId: x.classId, enrolledAt: new Date() } })
      }
    }
  }

  await tx.sundaySchoolRegistration.update({ where: { id }, data: { linkedFamilyId: familyId } })
  // Audit row commits with the approval; an audit failure rolls the whole approval back.
  await logAuditGuardedTx(tx, reviewerId, "SS_REGISTRATION_APPROVED", ENTITY, id, { mode: opts.mode, familyId, children: p.children.length, placed: placed.length })
  return { familyId, updatedChildren }
}

function approvalError(e: unknown, attempt: number): ActionResultWithSuccess | null {
  if (e instanceof AlreadyReviewedError) return { error: "This registration has already been reviewed." }
  const audited = auditTxErrorResult(e, "approveSundaySchoolRegistration", "Another change was in progress. Please try again.")
  if (audited) return audited
  if (e instanceof ArchivedFamilyError) return { error: "That family is archived — restore it before merging, or create a new family." }
  if (e instanceof NameClashError) return { error: "An adult with the same name as a child is already in that family. Choose another family or create a new one." }
  if (e instanceof ArchivedNameError) return { error: "An archived person in that family already has the same name as the parent or a child. Restore them first, or create a new family." }
  if (e instanceof ChildIdentityError) return { error: "A child already in that family has the same name but a different date of birth. Check the family, or create a new one." }
  if (e instanceof NotesTooLongError) return { error: "An existing person's notes are too long to add this registration's details. Shorten their notes first, then approve." }
  if (e instanceof ClassUnavailableError) return { error: "A chosen class is no longer available (archived, locked, or not in the current year). Pick another." }
  if (isP2002(e) && attempt === 0) return null
  if (e instanceof TargetFamilyMissingError) return { error: "That family no longer exists. Pick another or create a new family." }
  logger.error("approveSundaySchoolRegistration failed", { message: e instanceof Error ? e.message : "unknown" })
  // A second P2002 is the only case where retrying helps; anything else is not a retry problem.
  if (isP2002(e)) return { error: "Another approval just used the same family or child — please try again." }
  return { error: "Approval failed. Please try again, or contact an administrator if it keeps failing." }
}

/**
 * Approve a pending registration: create or merge the family, add parent and children, enrol the
 * children that were given a class. canEdit (not Headmaster: approval creates families and shows parent contact details); Sunday School parent registration must be on.
 * @param id registration id
 * @param opts `create`, or `merge` into an existing family
 * @param placements one entry per child to enrol (`classId` null = add the child without a class)
 */
export async function approveSundaySchoolRegistration(
  id: number, opts: ApproveOpts, placements: Placement[],
): Promise<ActionResultWithSuccess | { success: string; familyId: number }> {
  return guardedAction(
    { guard: canEdit, feature: "sundaySchoolRegistration", args: z.tuple([pgIdArg, approveOptsArg, z.array(placementArg).max(MAX_REGISTRATION_CHILDREN)]) },
    [id, opts, placements],
    async ({ session }, [rid, o, pl]) => approveImpl(session, rid, o, pl),
  )
}

async function approveImpl(
  session: Session, id: number, opts: ApproveOpts, placements: Placement[],
): Promise<ActionResultWithSuccess | { success: string; familyId: number }> {
  const reg = await prisma.sundaySchoolRegistration.findUnique({ where: { id } })
  if (!reg) return { error: "Registration not found" }
  if (reg.status === "APPROVED" && reg.linkedFamilyId) return { success: "Already approved", familyId: reg.linkedFamilyId }
  if (reg.status !== "PENDING") return { error: "This registration has already been reviewed." }

  let p: SundaySchoolRegistrationPayload
  try {
    p = readRegistrationPayload(reg.payload as string)
  } catch {
    return { error: "This registration could not be read, so it cannot be approved. Reject it instead." }
  }
  const seen = new Set<number>()
  for (const x of placements) {
    if (x.childIndex >= p.children.length || seen.has(x.childIndex)) return { error: "Invalid placements" }
    seen.add(x.childIndex)
  }

  const reviewerId = actorId(session)
  // Two reviewers can pass uniqueFamilyName's check-then-act read before either commits and then
  // race on Family.name's unique constraint — retry once on P2002 rather than surface a 500.
  let outcome: { familyId: number; updatedChildren: string[] } | undefined
  for (let attempt = 0; attempt < 2 && outcome === undefined; attempt++) {
    try {
      // Sequential writes plus class locks can outlast Prisma's 5s default interactive-transaction timeout.
      outcome = await prisma.$transaction((tx) => runApproval(tx, id, reviewerId, opts, p, placements), { timeout: 30_000, maxWait: 10_000 })
    } catch (e) {
      const result = approvalError(e, attempt)
      if (result) return result
    }
  }
  if (outcome === undefined) return { error: "Another approval just used the same family or child — please try again." }

  revalidatePath("/sunday-school/registrations")
  revalidatePath("/sunday-school", "layout") // overview and every class page the placements touched
  revalidatePath("/families")
  revalidatePath("/people")
  // Name each existing child the registration changed, so the reviewer knows to check that record.
  const success = outcome.updatedChildren.length
    ? `Registration approved. Existing child updated: ${outcome.updatedChildren.join(", ")}.`
    : "Registration approved"
  return { success, familyId: outcome.familyId }
}

/** Reject a registration. canEdit. The note is stored encrypted and never shown to the parent. */
export async function rejectSundaySchoolRegistration(id: number, note?: string): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canEdit, feature: "sundaySchoolRegistration", args: z.tuple([pgIdArg, z.string().max(1000).optional()]) },
    [id, note],
    async ({ session }, [rid, n]) => rejectImpl(session, rid, n),
  )
}

async function rejectImpl(session: Session, id: number, note?: string): Promise<ActionResultWithSuccess> {
  const reg = await prisma.sundaySchoolRegistration.findUnique({ where: { id }, select: { status: true } })
  if (!reg) return { error: "Registration not found" }
  if (reg.status !== "PENDING") return { error: "This registration has already been reviewed." }
  const reviewerId = actorId(session)
  const reviewNote = note?.trim().slice(0, 1000) || null

  let rejected: { count: number }
  try {
    rejected = await prisma.$transaction(async (tx) => {
      // Guarded updateMany: a concurrent approve/reject can't overwrite each other.
      const res = await tx.sundaySchoolRegistration.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "REJECTED", reviewNote: reviewNote ? encrypt(reviewNote) : null, reviewedById: reviewerId, reviewedAt: new Date() },
      })
      if (res.count > 0) await logAuditGuardedTx(tx, reviewerId, "SS_REGISTRATION_REJECTED", ENTITY, id, { hasNote: reviewNote !== null })
      return res
    })
  } catch (e) {
    const audited = auditTxErrorResult(e, "rejectSundaySchoolRegistration", "Another change was in progress. Please try again.")
    if (audited) return audited
    throw e
  }
  if (rejected.count === 0) return { error: "This registration has already been reviewed." }
  revalidatePath("/sunday-school/registrations")
  return { success: "Registration rejected" }
}
