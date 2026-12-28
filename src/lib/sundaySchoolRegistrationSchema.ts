// Client-safe: no server-only imports, so the public form can use MAX_REGISTRATION_CHILDREN.
import { z } from "zod"
import { isRealCalendarDate, isValidEmail, EMAIL_MSG, GENDER_MSG, DATE_MSG } from "@/lib/validation"
import { sydneyTodayYMD } from "@/lib/dates"

/** Most children one submission may carry (bounds the encrypt + review-screen work). */
export const MAX_REGISTRATION_CHILDREN = 6

/** Same limit as the Person edit form (person.ts), so an approved contact name stays editable. */
export const EMERGENCY_NAME_MAX = 100

const emailRule = z.string().trim().max(255, EMAIL_MSG).refine(isValidEmail, EMAIL_MSG)
const text = (max: number) => z.string().trim().min(1, "This field is required").max(max, `Must be ${max} characters or fewer`)
const optionalText = (max: number) =>
  z.string().trim().max(max, `Must be ${max} characters or fewer`).nullable().transform((v) => (v ? v : null))

/** Not after today in the church's time zone and not before 1900. */
function plausibleBirthDate(ymd: string): boolean {
  return ymd >= "1900-01-01" && ymd <= sydneyTodayYMD()
}

/**
 * Case- and space-insensitive identity key for a person's name. Shared by submit validation and the approval
 * matcher, so both agree on what "the same name" means (Person is unique per family + name).
 * @param firstName given name
 * @param lastName surname
 */
export function personNameKey(firstName: string, lastName: string): string {
  return JSON.stringify([firstName.trim().toLowerCase(), lastName.trim().toLowerCase()])
}

const nameKey = (p: { firstName: string; lastName: string }) => personNameKey(p.firstName, p.lastName)

// Submit accepts only MALE/FEMALE. Rows stored before that rule may hold null or OTHER, so
// readRegistrationPayload parses with the legacy rule or a pending review would throw.
const strictGender = z.enum(["MALE", "FEMALE"], { error: GENDER_MSG })
const legacyGender = z.enum(["MALE", "FEMALE", "OTHER"]).nullable()

const buildChild = <G extends z.ZodType>(gender: G) => z.object({
  firstName: text(100),
  lastName: text(100),
  // Calendar-checked: a crafted POST must not store a date that later breaks age maths.
  dateOfBirth: z.string().max(30, "Must be 30 characters or fewer").refine(isRealCalendarDate, DATE_MSG).refine(plausibleBirthDate, "Enter a realistic date of birth"),
  gender,
  // School grade this year, free text ("Prep", "Year 3"): staff map it to a class.
  grade: text(50),
  // Allergies / medical needs. Health data: encrypted inside the payload, then
  // into the child's encrypted Person.notes on approval.
  medicalNotes: optionalText(1000),
})

/** One parent's contact details; every field is required. */
const parentSchema = z.object({
  firstName: text(100),
  lastName: text(100),
  email: emailRule,
  mobile: text(50),
})

/** Australian states and territories offered on the form (same list as the membership form). */
export const AU_STATES = ["NSW", "VIC", "QLD", "SA", "WA", "TAS", "ACT", "NT"] as const

/** Family home address: all four parts required, Australian state and 4-digit postcode. */
export const addressSchema = z.object({
  street: text(500),
  suburb: text(100), // matches the family edit schema, so an approved address can be edited later
  state: z.enum(AU_STATES, { error: "Choose a state" }),
  postcode: z.string().trim().regex(/^\d{4}$/, "Enter a 4-digit postcode"),
})

/** What the public form submits: both parents, so a submit with one missing is refused with a Father/Mother label. */
export const submittedParentsSchema = z.object({ father: parentSchema, mother: parentSchema })

/**
 * Bring any stored shape to `parents`: the current form (`father` + `mother`), a registration stored before
 * two parents were collected (a single `parent`), or an already normalised payload (`parents`).
 */
function normaliseParents(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
  const { father, mother, parent, ...rest } = raw as Record<string, unknown>
  if (father !== undefined || mother !== undefined) return { ...rest, parents: [father, mother] }
  if (parent !== undefined && !("parents" in rest)) return { ...rest, parents: [parent] }
  return raw
}

/** Plain-English messages this schema sets itself; safe to show a public submitter as-is. */
export const PRIVACY_MSG = "You must accept the privacy notice"
export const NO_CHILD_MSG = "Add at least one child"
export const NO_PARENT_MSG = "Add a parent"

const buildSchema = <G extends z.ZodType, A extends z.ZodType>(gender: G, address: A) => z.preprocess(normaliseParents, z.object({
  // First = primary contact (father on new submissions). Registrations stored before the form collected two
  // parents carry one entry, so a read accepts 1 or 2; the submit action requires both.
  parents: z.array(parentSchema).min(1, NO_PARENT_MSG).max(2, "Must have 2 entries or fewer"),
  // Home address. Required on submit; registrations stored before the form asked for it carry none.
  address,
  children: z.array(buildChild(gender)).min(1, NO_CHILD_MSG).max(MAX_REGISTRATION_CHILDREN, `Must have ${MAX_REGISTRATION_CHILDREN} entries or fewer`),
  emergencyContact: z.object({ name: text(EMERGENCY_NAME_MAX), phone: text(50) }),
  photoConsent: z.boolean(),
  privacyConsent: z.literal(true, { error: PRIVACY_MSG }),
  notes: optionalText(1000),
}).superRefine((v, ctx) => {
  // Person is unique per family + name, so two people in one submission cannot share a name.
  const seen = new Set<string>()
  v.parents.forEach((p, i) => {
    const k = nameKey(p)
    if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["parents", i, "firstName"], message: "The parents need different names. Add a middle initial or nickname." })
    seen.add(k)
  })
  v.children.forEach((c, i) => {
    const k = nameKey(c)
    if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["children", i, "firstName"], message: "Each child needs a different name, and a child cannot share a parent's name. Add a middle initial or nickname." })
    seen.add(k)
  })
}))

export const sundaySchoolRegistrationSchema = buildSchema(strictGender, addressSchema)
/** Schema for rows already stored: tolerates the pre-rule null/OTHER gender. Never use for new submissions. */
export const storedSundaySchoolRegistrationSchema = buildSchema(legacyGender, addressSchema.optional())

/** Payload of a new submission: gender is strictly MALE/FEMALE. Use for anything that writes. */
export type SubmittedSundaySchoolRegistrationPayload = z.infer<typeof sundaySchoolRegistrationSchema>
/** Payload as stored: may hold the pre-rule null/OTHER gender. Assignable from the submitted type. */
export type SundaySchoolRegistrationPayload = z.infer<typeof storedSundaySchoolRegistrationSchema>
