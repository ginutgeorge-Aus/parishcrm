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
import { stripeConfigured, getStripe } from "@/lib/stripe"
import { trustedBaseUrl } from "@/lib/trustedBaseUrl"
import { checkoutIdempotencyKey, createSundaySchoolCheckoutSession, replacementTokenAnchor } from "@/lib/sundaySchoolCheckout"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { SUNDAY_SCHOOL_PAYMENT_METHODS, registrationFeeCents, MIN_CARD_TOTAL_CENTS } from "@/lib/sundaySchoolPayment"
import { issuePayToken, verifyPayToken, PAY_TOKEN_RE } from "@/lib/sundaySchoolPayToken"
import { currentSchoolYear } from "@/lib/sundaySchool"
import {
  MAX_REGISTRATION_CHILDREN, personNameKey, sundaySchoolRegistrationSchema, storedSundaySchoolRegistrationSchema, submittedParentsSchema, type SundaySchoolRegistrationPayload,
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
/** Thrown when a stored note or date of birth on a matched person cannot be decrypted: writing over it would destroy it. */
class UnreadableRecordError extends Error {}
/** Thrown when several existing children share a submitted child's name and their data does not pick one. */
class AmbiguousChildError extends Error {}
/** Thrown when several active adults in the family share the parent's name and a note would have to go to one of them. */
class AmbiguousParentError extends Error {}
/** Thrown when a matched person was edited after approval read them (the guarded write matched 0 rows). */
class ConcurrentEditError extends Error {}
/** Thrown when appending the registration details would push a matched person's notes past the edit-form limit. */
class NotesTooLongError extends Error {}

// Mirror the person edit form's limits (person.ts PersonSchema): a longer note would block every later edit.
const NOTES_MAX = 2000
const PASTORAL_NOTES_MAX = 5000

/** `next` is where the form sends the parent after a successful submit: a Stripe checkout URL or a same-site path. */
type SubmitResult = ActionResultWithSuccess | { error: string; field: string } | { success: string; next: string }
/** Random client key (UUID-like): letters, digits and dashes only, so it is safe to store and compare as-is. */
const idempotencyKeyArg = z.string().regex(/^[A-Za-z0-9-]{16,64}$/)
const submitInputArg = z.object({
  payload: z.unknown(), turnstileToken: z.string().max(4096, "Must be 4,096 characters or fewer").optional(), website: z.string().max(500, "Must be 500 characters or fewer").optional(),
  idempotencyKey: idempotencyKeyArg.optional(),
  paymentMethod: z.enum(SUNDAY_SCHOOL_PAYMENT_METHODS).optional(),
})
type SubmitInput = z.infer<typeof submitInputArg>

const SUBMIT_SUCCESS = "Thank you — your registration has been received. The Sunday School team will be in touch."

/**
 * The registration already stored under this idempotency key for the same parent email, or null. A key that
 * belongs to a different email is not a replay (a reused key must not swallow someone else's submission).
 * @param key client idempotency key
 * @param parentEmail submitted parent email
 */
async function findStoredSubmit(key: string, parentEmail: string): Promise<StoredSubmit | null> {
  const prior = await prisma.sundaySchoolRegistration.findUnique({
    where: { idempotencyKey: key },
    select: { id: true, emailHash: true, childCount: true, paymentMethod: true, paymentStatus: true, feeCents: true, stripeSessionId: true, status: true, createdAt: true },
  })
  return prior !== null && prior.emailHash === hmacEmail(parentEmail) ? prior : null
}

type StoredSubmit = {
  id: number
  childCount: number
  paymentMethod: "CARD" | "BANK_TRANSFER" | null
  paymentStatus: "UNPAID" | "PAID"
  feeCents: number | null
  stripeSessionId: string | null
  status: "PENDING" | "APPROVED" | "REJECTED"
  createdAt: Date
}

/** Same-site success path for a bank-transfer registration. Only a signed token: the page reads the amount and reference from the stored row. */
function bankTransferPath(reg: { id: number }): string {
  return `/sundayschoolform/success?method=bank&t=${encodeURIComponent(issuePayToken(reg.id))}`
}

/**
 * Answer a retry of a stored submit. An unpaid card registration gets its still-open checkout URL back. A row with no
 * session yet (the first request is still creating it, or died before storing it) gets the session created under the
 * same Stripe idempotency key as the first request, so Stripe hands back the SAME session, never a second payable one.
 * An expired session is replaced under a key derived from the expired session id, so two concurrent retries share one
 * replacement. A completed session (paid, webhook pending) is never replaced. Everything else repeats the first success.
 * @param stored the registration stored under the retry's idempotency key
 */
async function replaySubmit(stored: StoredSubmit): Promise<SubmitResult> {
  // Staff rejected this registration: never reopen payment (bank details or a new card session) for it.
  if (stored.status === "REJECTED" && stored.paymentMethod !== null && stored.paymentStatus === "UNPAID") {
    return { error: "This registration is no longer open for payment. Please contact the church." }
  }
  if (stored.paymentMethod === "BANK_TRANSFER" && stored.paymentStatus === "UNPAID") return { success: SUBMIT_SUCCESS, next: bankTransferPath(stored) }
  if (stored.paymentMethod !== "CARD" || stored.paymentStatus !== "UNPAID") return { success: SUBMIT_SUCCESS }
  // An unpaid card registration that cannot reach Stripe must not look like a success: the parent would believe payment began.
  const unavailable: SubmitResult = { error: "Card payment could not be reopened. Please try again, or contact the church." }
  if (!stripeConfigured()) return unavailable
  if (stored.feeCents == null || stored.childCount < 1) return unavailable
  const perChildCents = stored.feeCents / stored.childCount
  let idempotencyKey = checkoutIdempotencyKey(stored.id)
  // Anchor for the cancel-link token: the registration's creation time for the first session; for a replacement, the
  // expired session's expiry, but never earlier than the start of today (UTC), so a late replacement still gets a usable
  // link while same-day concurrent retries send identical params (a midnight straddle only fails one retry, which re-runs).
  let issuedAt = stored.createdAt
  if (stored.stripeSessionId) {
    try {
      const sess = await getStripe().checkout.sessions.retrieve(stored.stripeSessionId)
      if (sess.status === "open" && sess.url) return { success: SUBMIT_SUCCESS, next: sess.url }
      // Paid but the webhook has not landed yet: never open a second payable session.
      if (sess.status === "complete") return { success: SUBMIT_SUCCESS }
      if (sess.expires_at) issuedAt = replacementTokenAnchor(new Date(sess.expires_at * 1000))
    } catch (e) {
      logger.warn("[ss-registration] could not read checkout on retry", { error: e instanceof Error ? e.message : String(e) })
      return unavailable
    }
    idempotencyKey = checkoutIdempotencyKey(stored.id, stored.stripeSessionId)
  }
  const origin = returnOrigin()
  if (!origin) return unavailable
  try {
    const fresh = await createSundaySchoolCheckoutSession({ id: stored.id, perChildCents, childCount: stored.childCount, createdAt: issuedAt }, origin, idempotencyKey)
    await prisma.sundaySchoolRegistration.update({ where: { id: stored.id }, data: { stripeSessionId: fresh.id } })
    return { success: SUBMIT_SUCCESS, next: fresh.url }
  } catch (e) {
    logger.error("[ss-registration] could not open card checkout on retry", { error: e instanceof Error ? e.message : String(e) })
    return unavailable
  }
}

/**
 * Reopen card payment for a registration whose parent backed out of Stripe. The registration is found from the signed
 * token on the cancel link, never from a client-supplied id or amount, and the fee comes from the stored row. Reuses the
 * replay path, so an open session is returned as-is and an expired one is replaced under one idempotency key.
 * @param token the signed `t` value from the cancel return URL
 */
export async function retrySundaySchoolCardPayment(token: string): Promise<SubmitResult> {
  return guardedAction({ guard: "public", args: z.tuple([z.string().regex(PAY_TOKEN_RE)]) }, [token], async (_ctx, [t]): Promise<SubmitResult> => {
    const { key: rateKey } = resolveClientIp(await headers())
    if (!await rateLimit(`ssreg:retry:${rateKey}`, 20, 60_000)) return { error: "Too many attempts. Please try again later." }
    if (await featureGuard("sundaySchoolRegistration")) return { error: PUBLIC_FEATURE_OFF_MESSAGE }
    const id = verifyPayToken(t)
    if (id === null) return { error: "This payment link is not valid. Please contact the church." }
    const stored = await prisma.sundaySchoolRegistration.findUnique({
      where: { id },
      select: { id: true, childCount: true, paymentMethod: true, paymentStatus: true, feeCents: true, stripeSessionId: true, status: true, createdAt: true },
    })
    if (!stored || stored.status === "REJECTED") return { error: "This payment link is not valid. Please contact the church." }
    if (stored.paymentMethod !== "CARD") return { error: "This registration is not set up for card payment. Please contact the church." }
    if (stored.paymentStatus === "PAID") return { success: "This registration fee is already paid. Thank you." }
    return replaySubmit(stored)
  })
}

/**
 * Trusted origin (scheme + host) for Stripe's return URLs, from server config only: Stripe redirects the parent
 * there after a real charge, so a request header would be an open redirect. Empty when unusable.
 */
function returnOrigin(): string {
  try {
    const { origin } = new URL(trustedBaseUrl() ?? "")
    return origin === "null" ? "" : origin
  } catch {
    return ""
  }
}

/**
 * After the PENDING row exists: open the Stripe checkout (card) or point at the bank-transfer instructions. A card
 * session that cannot be created deletes the unpaid row, so the parent's retry starts clean instead of leaving a
 * registration that claims a card payment that never began.
 * @param row the stored row
 * @param perChildCents server-computed fee per child
 * @param childCount children on the request
 */
async function startPayment(row: { id: number; paymentMethod: "CARD" | "BANK_TRANSFER" | null; feeCents: number | null; createdAt: Date }, perChildCents: number, childCount: number): Promise<SubmitResult> {
  if (row.paymentMethod === "BANK_TRANSFER") return { success: SUBMIT_SUCCESS, next: bankTransferPath(row) }
  if (row.paymentMethod !== "CARD") return { success: SUBMIT_SUCCESS }
  const origin = returnOrigin()
  const fail = async (): Promise<SubmitResult> => {
    await prisma.sundaySchoolRegistration.deleteMany({ where: { id: row.id, paymentStatus: "UNPAID", stripeSessionId: null } })
    return { error: "Card payment could not be started. Please try again, or choose bank transfer." }
  }
  if (!origin) return fail()
  try {
    const session = await createSundaySchoolCheckoutSession({ id: row.id, perChildCents, childCount, createdAt: row.createdAt }, origin, checkoutIdempotencyKey(row.id))
    await prisma.sundaySchoolRegistration.update({ where: { id: row.id }, data: { stripeSessionId: session.id } })
    return { success: SUBMIT_SUCCESS, next: session.url }
  } catch (e) {
    logger.error("[ss-registration] card checkout could not be started", { error: e instanceof Error ? e.message : String(e) })
    return fail()
  }
}

/**
 * Public parent registration submit: honeypot → in-memory per-IP throttle → feature check
 * (generic wording) → validation → Turnstile → per-IP and per-email DB quotas. Creates a
 * PENDING row only; no Person, family or enrolment exists until staff approve. An optional `idempotencyKey`
 * makes a retry (after a lost response) return the first submit's success instead of a second row.
 */
export async function submitSundaySchoolRegistration(rawInput: SubmitInput): Promise<SubmitResult> {
  return guardedAction({ guard: "public", args: z.tuple([submitInputArg]) }, [rawInput], async (_ctx, [input]): Promise<SubmitResult> => {
    if (input.website && input.website.trim().length > 0) return { error: "Submission failed" }

    const { ip, key: rateKey } = resolveClientIp(await headers())
    if (!await rateLimit(`ssreg:pre:${rateKey}`, 30, 60_000)) return { error: "Too many submissions. Please try again later." }
    if (await featureGuard("sundaySchoolRegistration")) return { error: PUBLIC_FEATURE_OFF_MESSAGE }

    // New submissions carry both parents (stored rows from before may hold one, but a submit may not).
    const raw: Record<string, unknown> = typeof input.payload === "object" && input.payload !== null ? (input.payload as Record<string, unknown>) : {}
    const bothParents = submittedParentsSchema.safeParse({ father: raw.father, mother: raw.mother })
    if (!bothParents.success) return firstIssueMessage(bothParents.error)
    const parsed = sundaySchoolRegistrationSchema.safeParse(input.payload)
    if (!parsed.success) {
      // A retry of a registration stored before the male/female rule may carry the legacy gender. Replay it
      // (read-only lookup) rather than reject it, so a rolling deploy does not strand the client.
      if (input.idempotencyKey) {
        const legacy = storedSundaySchoolRegistrationSchema.safeParse(input.payload)
        if (legacy.success) {
          const stored = await findStoredSubmit(input.idempotencyKey, legacy.data.parents[0].email)
          if (stored) return replaySubmit(stored)
        }
      }
      return firstIssueMessage(parsed.error, { trustCustom: true })
    }

    const p = parsed.data
    // The father is the primary contact: his details fill the row's contact columns and the quota keys.
    const primary = p.parents[0]
    const email = primary.email.toLowerCase()
    // A retry of a submit whose response was lost: answer with the first row's success. Checked before payment
    // validation (settings may have changed since the first submit: the stored row stays authoritative), before
    // Turnstile (its token is single-use, so a retry's token may be spent) and before the quotas (a retry is not a new request).
    const key = input.idempotencyKey
    if (key) {
      const stored = await findStoredSubmit(key, primary.email)
      if (stored) return replaySubmit(stored)
    }

    // The fee and the allowed methods come from the server's settings, never from the client. An unreadable
    // setting must stop the submit: treating it as "no fee" would store a free registration.
    let pay: Awaited<ReturnType<typeof readSundaySchoolPaymentSettings>>
    try {
      pay = await readSundaySchoolPaymentSettings()
    } catch (e) {
      logger.error("[ss-registration] payment settings unreadable at submit", { error: e instanceof Error ? e.message : String(e) })
      return { error: "Registration is temporarily unavailable. Please try again in a moment." }
    }
    const method = pay.paymentRequired ? input.paymentMethod : undefined
    if (pay.paymentRequired) {
      const allowed = method === "CARD" ? pay.cardAvailable : method === "BANK_TRANSFER" ? pay.bankAvailable : false
      if (!allowed) return { error: "Choose how you will pay the registration fee.", field: "paymentMethod" }
    }
    const feeCents = pay.paymentRequired ? registrationFeeCents(pay.feePerChildCents, p.children.length) : null
    // Stripe's minimum applies to the total charged, so check the computed total, not just the per-child fee.
    if (method === "CARD" && feeCents !== null && feeCents < MIN_CARD_TOTAL_CENTS) {
      return { error: "This total is too small to pay by card. Please choose bank transfer.", field: "paymentMethod" }
    }

    if (!(await verifyTurnstile(input.turnstileToken, ip))) return { error: "Verification failed. Please try again." }
    // Keyed on the blind index so the parent's address is not stored in plain text in RateLimit.
    if (!(await dbRateLimit(`ssreg:ip:${rateKey}`, 10, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }
    if (!(await dbRateLimit(`ssreg:email:${hmacEmail(email)}`, 3, 60 * 60 * 1000))) return { error: "Too many submissions. Please try again later." }

    const data = {
      payload: encryptRegistrationPayload(p),
      parentName: `${primary.firstName} ${primary.lastName}`,
      childCount: p.children.length,
      email: encrypt(primary.email),
      emailHash: hmacEmail(primary.email),
      mobile: encrypt(primary.mobile),
      mobileHash: hmacMobile(primary.mobile),
      paymentMethod: method ?? null,
      feeCents,
    }
    const select = { id: true, paymentMethod: true, feeCents: true, createdAt: true } as const
    let row: { id: number; paymentMethod: "CARD" | "BANK_TRANSFER" | null; feeCents: number | null; createdAt: Date }
    try {
      row = await prisma.sundaySchoolRegistration.create({ data: { ...data, idempotencyKey: key ?? null }, select })
    } catch (e) {
      if (!key || !isP2002(e)) throw e
      // The key is taken. Same parent: a concurrent twin already stored this request. Another parent
      // (e.g. a corrected email on a resubmit): store this one without the key so it is never dropped.
      const twin = await findStoredSubmit(key, primary.email)
      if (twin) return replaySubmit(twin)
      row = await prisma.sundaySchoolRegistration.create({ data: { ...data, idempotencyKey: null }, select })
    }
    return startPayment(row, pay.feePerChildCents, p.children.length)
  })
}

/** An address as shown to the reviewer; every part is plaintext here, never stored in this form. */
export type ReviewAddress = { street: string; suburb: string; state: string; postcode: string }

/** `address` is the family's stored address, or null when the family has none (or it cannot be read). */
export type RegistrationMatch = { familyId: number; familyName: string; reason: "email" | "mobile" | "surname"; memberCount: number; address: ReviewAddress | null }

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
  const sel = { familyId: true, family: { select: { name: true, address: true, suburb: true, state: true, postcode: true, _count: { select: { people: { where: { archivedAt: null } } } } } } } as const
  type Hit = { familyId: number; family: { name: string; address: string | null; suburb: string | null; state: string | null; postcode: string | null; _count: { people: number } } }
  const push = (h: Hit, reason: RegistrationMatch["reason"]) => {
    if (seen.has(h.familyId)) return
    seen.add(h.familyId)
    out.push({ familyId: h.familyId, familyName: h.family.name, reason, memberCount: h.family._count.people, address: storedAddress(h.family) })
  }
  // The row's own hashes are the primary parent's; the payload adds the second parent's email and mobile.
  const parents = registrationParents(reg.payload)
  const emailHashes = [...new Set([reg.emailHash, ...(parents?.map((x) => hmacEmail(x.email)) ?? [])].filter((x): x is string => !!x))]
  const mobileHashes = [...new Set([reg.mobileHash, ...(parents?.map((x) => hmacMobile(x.mobile)) ?? [])].filter((x): x is string => !!x))]
  for (const emailHash of emailHashes) for (const h of await prisma.person.findMany({ where: { emailHash, archivedAt: null, family: { archivedAt: null } }, select: sel })) push(h, "email")
  for (const mobileHash of mobileHashes) for (const h of await prisma.person.findMany({ where: { mobileHash, archivedAt: null, family: { archivedAt: null } }, select: sel })) push(h, "mobile")
  for (const surname of registrationSurnames(parents, reg.parentName)) {
    for (const h of await prisma.person.findMany({ where: { lastName: { equals: surname, mode: "insensitive" }, archivedAt: null, family: { archivedAt: null } }, select: sel, distinct: ["familyId"], orderBy: { id: "asc" }, take: 10 })) push(h, "surname")
  }
  return out.slice(0, 10)
}

/** A family's stored (encrypted) address as plaintext, or null when it has none. An unreadable part reads as blank. */
function storedAddress(f: { address: string | null; suburb: string | null; state: string | null; postcode: string | null }): ReviewAddress | null {
  const a = { street: readStoredOrNull(f.address) ?? "", suburb: readStoredOrNull(f.suburb) ?? "", state: readStoredOrNull(f.state) ?? "", postcode: readStoredOrNull(f.postcode) ?? "" }
  return a.street || a.suburb || a.state || a.postcode ? a : null
}

/** The submitted parents, or null when the stored payload cannot be read. */
function registrationParents(payload: unknown): SundaySchoolRegistrationPayload["parents"] | null {
  try {
    return readRegistrationPayload(payload as string).parents
  } catch {
    return null
  }
}

/**
 * Surnames to match families on: each submitted parent's `lastName`, so "Mary Jane Smith" matches Smith and
 * "Ana de Silva" matches de Silva. An unreadable payload falls back to everything after the first token of
 * the display name.
 * @param parents parents from the stored payload, or null when unreadable
 * @param parentName plaintext "first last" display name
 */
function registrationSurnames(parents: SundaySchoolRegistrationPayload["parents"] | null, parentName: string): string[] {
  const names = parents ? parents.map((x) => x.lastName.trim()) : [parentName.trim().split(/\s+/).slice(1).join(" ")]
  const unique = new Map(names.filter(Boolean).map((n) => [n.toLowerCase(), n]))
  return [...unique.values()]
}

const placementArg = z.object({
  childIndex: z.number().int().min(0).max(MAX_REGISTRATION_CHILDREN - 1, `Must be ${MAX_REGISTRATION_CHILDREN - 1} or less`),
  classId: pgIdArg.nullable(),
})
const approveOptsArg = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("create") }),
  // `address` only matters when the family already has one: "keep" (default) leaves it, "registration" replaces it.
  z.object({ mode: z.literal("merge"), familyId: pgIdArg, address: z.enum(["keep", "registration"]).optional() }),
])
type Placement = z.infer<typeof placementArg>
type ApproveOpts = z.infer<typeof approveOptsArg>

type ExistingPerson = {
  id: number; firstName: string; lastName: string; role: FamilyRole; archivedAt: Date | null
  notes?: string | null; pastoralNotes?: string | null; dateOfBirth?: string | null; gender?: string | null
  emergencyContactName?: string | null; emergencyContactPhone?: string | null
  updatedAt?: Date
}
const personKey = personNameKey

/** Family edit form limit (family.ts FamilySchema): a longer stored name would block every later edit. */
const FAMILY_NAME_MAX = 200

/**
 * Family.name is unique: disambiguate a same-surname family with the parent's first name, then a counter.
 * Every candidate stays within FAMILY_NAME_MAX: the base is shortened to leave room for the counter.
 * @param tx approval transaction
 * @param surname parent surname
 * @param firstName parent given name
 */
async function uniqueFamilyName(tx: Prisma.TransactionClient, surname: string, firstName: string): Promise<string> {
  const free = async (name: string) => !(await tx.family.findFirst({ where: { name }, select: { id: true } }))
  for (const name of [surname, `${firstName} ${surname}`]) {
    const candidate = name.slice(0, FAMILY_NAME_MAX)
    if (await free(candidate)) return candidate
  }
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`
    const name = `${`${firstName} ${surname}`.slice(0, FAMILY_NAME_MAX - suffix.length)}${suffix}`
    if (await free(name)) return name
  }
}

function parentData(familyId: number, p: SundaySchoolRegistrationPayload, parent: SundaySchoolRegistrationPayload["parents"][number], primary: boolean, role: FamilyRole) {
  const data: Record<string, unknown> = {
    familyId, firstName: parent.firstName, lastName: parent.lastName, role,
    // Not a member just because they registered a child: staff reclassify if they join.
    classification: "VISITOR", email: parent.email, mobile: parent.mobile,
    // The form collects no email-marketing consent: do not inherit the column default of true.
    emailConsent: false,
  }
  // The registration note goes on the primary parent only.
  if (primary && p.notes) data.notes = p.notes
  encryptPersonFields(data)
  return data
}

/**
 * Gender to store on a child. A pending row saved before the male/female rule may carry OTHER (or null): those
 * leave the gender empty for staff to set, rather than recording a value the form no longer offers.
 * @param g the payload child's gender
 */
function approvedGender(g: string | null | undefined): "MALE" | "FEMALE" | null {
  return g === "MALE" || g === "FEMALE" ? g : null
}

function childData(familyId: number, p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]) {
  const data: Record<string, unknown> = {
    familyId, firstName: c.firstName, lastName: c.lastName, role: "CHILD", classification: "STUDENT",
    dateOfBirth: c.dateOfBirth, notes: buildChildNotes(p, c),
    emergencyContactName: p.emergencyContact.name, emergencyContactPhone: p.emergencyContact.phone,
  }
  const gender = approvedGender(c.gender)
  if (gender) data.gender = gender
  // Health data goes to the role-gated pastoral field, not the general notes every viewer can read.
  const health = buildChildHealthNotes(c)
  if (health) data.pastoralNotes = health
  encryptPersonFields(data)
  return data
}

/**
 * Plaintext of a stored encrypted field.
 * @param v stored (encrypted) value
 * @throws UnreadableRecordError when it cannot be decrypted, so approval stops instead of overwriting it
 */
function readStored(v: string): string {
  try {
    return decrypt(v)
  } catch {
    throw new UnreadableRecordError()
  }
}

/** Plaintext of a stored encrypted field, or null when it is empty or cannot be decrypted. */
function readStoredOrNull(v: string | null | undefined): string | null {
  if (!v) return null
  try {
    return decrypt(v)
  } catch {
    return null
  }
}

/**
 * Decrypted `existing` note followed by `addition`, a blank line between, so earlier notes are kept.
 * @param existing stored (encrypted) note, or null
 * @param addition plaintext to append
 * @param max edit-form limit for the field; longer throws NotesTooLongError
 */
function appendNote(existing: string | null | undefined, addition: string, max: number): string {
  const prior = existing ? readStored(existing).trim() : ""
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
  // An unreadable stored half is neither empty nor a match: leave the contact alone rather than overwrite it.
  if ((e.emergencyContactName && readStoredOrNull(e.emergencyContactName) === null) || (e.emergencyContactPhone && readStoredOrNull(e.emergencyContactPhone) === null)) return {}
  const name = readStoredOrNull(e.emergencyContactName)
  const phone = readStoredOrNull(e.emergencyContactPhone)
  if (!name && !phone) return { emergencyContactName: contact.name, emergencyContactPhone: contact.phone }
  // A phone with no digits ("unknown", "N/A") has an empty key and must never count as a match.
  const phoneKey = phone ? contactPhoneKey(phone) : ""
  if (!name && phoneKey && phoneKey === contactPhoneKey(contact.phone)) return { emergencyContactName: contact.name }
  if (!phone && name && contactNameKey(name) === contactNameKey(contact.name)) return { emergencyContactPhone: contact.phone }
  return {}
}

/**
 * Update data for a child already in the family: the registration's grade/photo line and health notes are
 * appended (never replace), date of birth and gender fill only an empty field (a submitted gender that differs from
 * the stored one is intentionally left unapplied, with no error: staff data wins), and the emergency contact follows
 * {@link emergencyContactFill}. A stored date of birth on a different day means a different child with the
 * same name, so approval stops instead of merging them.
 * @param e the matched existing child
 * @param p the registration payload
 * @param c the submitted child
 */
function matchedChildData(e: ExistingPerson, p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]) {
  const storedDob = e.dateOfBirth ? readStored(e.dateOfBirth) : null
  if (storedDob && dateOnly(storedDob) !== c.dateOfBirth) throw new ChildIdentityError()
  const data: Record<string, unknown> = { notes: appendNote(e.notes, buildChildNotes(p, c), NOTES_MAX) }
  const health = buildChildHealthNotes(c)
  if (health) data.pastoralNotes = appendNote(e.pastoralNotes, health, PASTORAL_NOTES_MAX)
  if (!storedDob) data.dateOfBirth = c.dateOfBirth
  // Fill an empty gender only: a value staff already recorded is never overwritten. A submitted gender that
  // differs from the stored one is dropped on purpose (unlike a date of birth it does not identify a different
  // child, and a parent-supplied value must not block approval or override staff).
  const gender = approvedGender(c.gender)
  if (!e.gender && gender) data.gender = gender
  Object.assign(data, emergencyContactFill(e, p.emergencyContact))
  encryptPersonFields(data)
  return data
}

/**
 * The one existing child a submitted child maps to, when several share its name (the Person index is
 * case-sensitive, so "Sam Example" and "SAM Example" can sit in one family). The stored date of birth picks:
 * exactly one with the submitted date, else exactly one with no date. Row order never decides.
 * @param candidates active existing children with the same name key (non-empty)
 * @param dateOfBirth the submitted child's date of birth (YYYY-MM-DD)
 * @throws AmbiguousChildError when the data does not identify one child
 * @throws ChildIdentityError when every candidate has a different date of birth
 */
function pickChild(candidates: ExistingPerson[], dateOfBirth: string): ExistingPerson {
  if (candidates.length === 1) return candidates[0]
  const dobOf = (e: ExistingPerson) => (e.dateOfBirth ? dateOnly(readStored(e.dateOfBirth)) : null)
  const same = candidates.filter((e) => dobOf(e) === dateOfBirth)
  if (same.length === 1) return same[0]
  if (same.length > 1) throw new AmbiguousChildError()
  const undated = candidates.filter((e) => dobOf(e) === null)
  if (undated.length === 1) return undated[0]
  if (undated.length > 1) throw new AmbiguousChildError()
  throw new ChildIdentityError()
}

/**
 * Write to a person already in the family, guarded on the `updatedAt` read earlier in the transaction: a staff
 * edit that committed in between matches 0 rows, so approval aborts instead of overwriting it (same optimistic
 * guard as updatePerson).
 * @param tx approval transaction
 * @param e the existing person as read
 * @param data encrypted update data
 * @throws ConcurrentEditError when the row changed since it was read
 */
async function updateExistingPerson(tx: Prisma.TransactionClient, e: ExistingPerson, data: Record<string, unknown>): Promise<void> {
  const res = await tx.person.updateMany({ where: e.updatedAt ? { id: e.id, updatedAt: e.updatedAt } : { id: e.id }, data: data as never })
  if (res.count === 0) throw new ConcurrentEditError()
}

/**
 * On a merge into an existing family, apply the registration's address. A family with no address always gets it.
 * A family that already has one keeps it unless the reviewer chose the registration's (`"registration"`): staff-maintained
 * data is never overwritten by a public submission without that explicit choice.
 * @param tx approval transaction
 * @param familyId target family (row already locked)
 * @param a the registration's address, absent on registrations stored before it was collected
 * @param choice the reviewer's pick when the family already has an address; anything but "registration" keeps it
 */
async function applyFamilyAddress(
  tx: Prisma.TransactionClient, familyId: number, a: SundaySchoolRegistrationPayload["address"], choice: "keep" | "registration" | undefined,
): Promise<void> {
  if (!a) return
  const fam = await tx.family.findUnique({ where: { id: familyId }, select: { address: true, suburb: true, state: true, postcode: true } })
  if (!fam) return
  // Same reading as the review screen: parts that cannot be decrypted count as blank, so the two never disagree.
  const hasAddress = storedAddress(fam) !== null
  if (hasAddress && choice !== "registration") return
  const data: Record<string, unknown> = { address: a.street, suburb: a.suburb, state: a.state, postcode: a.postcode }
  encryptFamilyFields(data as never)
  await tx.family.update({ where: { id: familyId }, data: data as never })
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
    const name = await uniqueFamilyName(tx, p.parents[0].lastName.trim(), p.parents[0].firstName.trim())
    const a = p.address
    const famData: Record<string, unknown> = {
      name, joinedDate: sydneyToday(),
      ...(a ? { address: a.street, suburb: a.suburb, state: a.state, postcode: a.postcode } : {}),
    }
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
    await applyFamilyAddress(tx, familyId, p.address, opts.address)
  }

  // Person is unique per family + name, archived rows included. Active people count as "already present";
  // an archived namesake cannot be reused or duplicated, so it gets its own error instead of a P2002 retry loop.
  const existing: ExistingPerson[] = await tx.person.findMany({
    where: { familyId },
    select: {
      id: true, firstName: true, lastName: true, role: true, archivedAt: true,
      notes: true, pastoralNotes: true, dateOfBirth: true, gender: true, emergencyContactName: true, emergencyContactPhone: true, updatedAt: true,
    },
  })
  const active = existing.filter((e) => e.archivedAt === null)
  activeRoles = active.map((e) => e.role)
  // A child only matches an existing CHILD: an adult who shares the child's name must not be enrolled.
  const childrenByKey = new Map<string, ExistingPerson[]>()
  for (const e of active.filter((x) => x.role === "CHILD")) {
    const k = personKey(e.firstName, e.lastName)
    childrenByKey.set(k, [...(childrenByKey.get(k) ?? []), e])
  }
  // The Person index is case-sensitive, so "Pat Example" and "PAT Example" can both be active adults: keep all.
  const adultsByKey = new Map<string, ExistingPerson[]>()
  for (const e of active.filter((x) => x.role !== "CHILD")) {
    const k = personKey(e.firstName, e.lastName)
    adultsByKey.set(k, [...(adultsByKey.get(k) ?? []), e])
  }
  const archivedKeys = new Set(existing.filter((e) => e.archivedAt !== null).map((e) => personKey(e.firstName, e.lastName)))

  // Every name check runs before the first write. The first parent (father) is the primary: he gets the HEAD
  // seed role and the registration note; the second gets SPOUSE (both fall back to OTHER via resolveMergedRole).
  for (const parent of p.parents) {
    const parentKey = personKey(parent.firstName, parent.lastName)
    if (childrenByKey.has(parentKey)) throw new NameClashError()
    if (archivedKeys.has(parentKey)) throw new ArchivedNameError()
  }
  if (p.notes && (adultsByKey.get(personKey(p.parents[0].firstName, p.parents[0].lastName))?.length ?? 0) > 1) throw new AmbiguousParentError()
  for (const [i, parent] of p.parents.entries()) {
    const existingParent = adultsByKey.get(personKey(parent.firstName, parent.lastName))?.[0]
    if (!existingParent) {
      const role = resolveMergedRole(i === 0 ? "HEAD" : "SPOUSE", activeRoles)
      activeRoles.push(role)
      await tx.person.create({ data: parentData(familyId, p, parent, i === 0, role) as never })
    } else if (i === 0 && p.notes) {
      // Keep the parent's message: it would otherwise reach no Person record once the payload is purged.
      const data: Record<string, unknown> = { notes: appendNote(existingParent.notes, `Sunday School registration note: ${p.notes}`, NOTES_MAX) }
      encryptPersonFields(data)
      await updateExistingPerson(tx, existingParent, data)
    }
  }
  // The schema already rejects two submitted people with one name, so each key here is one distinct child.
  const childIds: number[] = []
  const updatedChildren: string[] = []
  for (const c of p.children) {
    const key = personKey(c.firstName, c.lastName)
    const candidates = childrenByKey.get(key)
    const match = candidates ? pickChild(candidates, c.dateOfBirth) : undefined
    if (!match && adultsByKey.has(key)) throw new NameClashError()
    if (!match && archivedKeys.has(key)) throw new ArchivedNameError()
    if (match) {
      await updateExistingPerson(tx, match, matchedChildData(match, p, c))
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
      if (!current) await tx.sundaySchoolEnrolment.create({ data: { classId: x.classId, personId, year: thisYear, enrolledAt: new Date() } })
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
  if (e instanceof AmbiguousChildError) return { error: "Several children in that family match one submitted child by name and the stored dates of birth do not tell them apart. Check the family's records, or create a new family." }
  if (e instanceof AmbiguousParentError) return { error: "Several adults in that family share the parent's name, so the registration note cannot be filed on one of them. Check the family's records, or create a new family." }
  if (e instanceof UnreadableRecordError) return { error: "An existing person's stored notes or date of birth could not be read, so approval would overwrite them. Ask an administrator to check that record first." }
  if (e instanceof ConcurrentEditError) return { error: "A person in that family was edited while approving. Please try again." }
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
    { guard: canEdit, feature: "sundaySchoolRegistration", args: z.tuple([pgIdArg, approveOptsArg, z.array(placementArg).max(MAX_REGISTRATION_CHILDREN, `Must have ${MAX_REGISTRATION_CHILDREN} entries or fewer`)]) },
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

/**
 * Mark a bank-transfer registration fee as received. canEdit. Only an UNPAID bank-transfer row moves: card payments
 * are settled by the Stripe webhook alone, so staff cannot mark a card row paid by hand.
 * @param id registration id
 */
export async function markSundaySchoolRegistrationPaid(id: number): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canEdit, feature: "sundaySchoolRegistration", args: z.tuple([pgIdArg]) },
    [id],
    async ({ session }, [rid]): Promise<ActionResultWithSuccess> => {
      const reviewerId = actorId(session)
      let marked: { count: number }
      try {
        marked = await prisma.$transaction(async (tx) => {
          const res = await tx.sundaySchoolRegistration.updateMany({
            where: { id: rid, paymentMethod: "BANK_TRANSFER", paymentStatus: "UNPAID" },
            data: { paymentStatus: "PAID" },
          })
          if (res.count > 0) await logAuditGuardedTx(tx, reviewerId, "SS_REGISTRATION_MARKED_PAID", ENTITY, rid, { method: "BANK_TRANSFER" })
          return res
        })
      } catch (e) {
        const audited = auditTxErrorResult(e, "markSundaySchoolRegistrationPaid", "Another change was in progress. Please try again.")
        if (audited) return audited
        throw e
      }
      if (marked.count === 0) return { error: "This registration is not an unpaid bank transfer." }
      revalidatePath("/sunday-school/registrations")
      return { success: "Marked as paid" }
    },
  )
}

/** Reject a registration. canEdit. The note is stored encrypted and never shown to the parent. */
export async function rejectSundaySchoolRegistration(id: number, note?: string): Promise<ActionResultWithSuccess> {
  return guardedAction(
    { guard: canEdit, feature: "sundaySchoolRegistration", args: z.tuple([pgIdArg, z.string().max(1000, "Must be 1,000 characters or fewer").optional()]) },
    [id, note],
    async ({ session }, [rid, n]) => rejectImpl(session, rid, n),
  )
}

async function rejectImpl(session: Session, id: number, note?: string): Promise<ActionResultWithSuccess> {
  const reg = await prisma.sundaySchoolRegistration.findUnique({ where: { id }, select: { status: true, paymentStatus: true } })
  if (!reg) return { error: "Registration not found" }
  if (reg.status !== "PENDING") return { error: "This registration has already been reviewed." }
  // A paid fee would be stranded on a rejected row (the webhook never marks a rejected row paid, and nothing refunds it).
  // There is no refund-reconciliation action yet, so a PAID row is blocked here and handled by the administrator.
  if (reg.paymentStatus !== "UNPAID") return { error: "This registration's fee is already paid, so it cannot be rejected here. Ask the administrator to reconcile the payment first." }
  const reviewerId = actorId(session)
  const reviewNote = note?.trim().slice(0, 1000) || null

  let rejected: { count: number }
  try {
    rejected = await prisma.$transaction(async (tx) => {
      // Guarded updateMany: a concurrent approve/reject can't overwrite each other.
      const res = await tx.sundaySchoolRegistration.updateMany({
        where: { id, status: "PENDING", paymentStatus: "UNPAID" },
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
  if (rejected.count === 0) return { error: "This registration has already been reviewed or paid." }
  revalidatePath("/sunday-school/registrations")
  return { success: "Registration rejected" }
}
