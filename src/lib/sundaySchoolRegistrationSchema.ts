// Client-safe: no server-only imports, so the public form can use MAX_REGISTRATION_CHILDREN.
import { z } from "zod"
import { isRealCalendarDate, isValidEmail, EMAIL_MSG } from "@/lib/validation"
import { sydneyTodayYMD } from "@/lib/dates"

/** Most children one submission may carry (bounds the encrypt + review-screen work). */
export const MAX_REGISTRATION_CHILDREN = 6

/** Same limit as the Person edit form (person.ts), so an approved contact name stays editable. */
export const EMERGENCY_NAME_MAX = 100

const DATE_MSG = "Enter a valid date"
const emailRule = z.string().trim().max(255, EMAIL_MSG).refine(isValidEmail, EMAIL_MSG)
const text = (max: number) => z.string().trim().min(1, "This field is required").max(max, "Too long")
const optionalText = (max: number) =>
  z.string().trim().max(max, "Too long").nullable().transform((v) => (v ? v : null))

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

const child = z.object({
  firstName: text(100),
  lastName: text(100),
  // Calendar-checked: a crafted POST must not store a date that later breaks age maths.
  dateOfBirth: z.string().max(30).refine(isRealCalendarDate, DATE_MSG).refine(plausibleBirthDate, "Enter a realistic date of birth"),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).nullable(),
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

export const sundaySchoolRegistrationSchema = z.preprocess(normaliseParents, z.object({
  // First = primary contact (father on new submissions). Registrations stored before the form collected two
  // parents carry one entry, so a read accepts 1 or 2; the submit action requires both.
  parents: z.array(parentSchema).min(1, NO_PARENT_MSG).max(2),
  children: z.array(child).min(1, NO_CHILD_MSG).max(MAX_REGISTRATION_CHILDREN),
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

export type SundaySchoolRegistrationPayload = z.output<typeof sundaySchoolRegistrationSchema>
