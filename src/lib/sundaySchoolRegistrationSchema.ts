// Client-safe: no server-only imports, so the public form can use MAX_REGISTRATION_CHILDREN.
import { z } from "zod"
import { isRealCalendarDate, isValidEmail, EMAIL_MSG, GENDER_MSG } from "@/lib/validation"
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

// Submit accepts only MALE/FEMALE. Rows stored before that rule may hold null or OTHER, so
// readRegistrationPayload parses with the legacy rule or a pending review would throw.
const strictGender = z.enum(["MALE", "FEMALE"], { error: GENDER_MSG })
const legacyGender = z.enum(["MALE", "FEMALE", "OTHER"]).nullable()

const buildChild = <G extends z.ZodType>(gender: G) => z.object({
  firstName: text(100),
  lastName: text(100),
  // Calendar-checked: a crafted POST must not store a date that later breaks age maths.
  dateOfBirth: z.string().max(30).refine(isRealCalendarDate, DATE_MSG).refine(plausibleBirthDate, "Enter a realistic date of birth"),
  gender,
  // School grade this year, free text ("Prep", "Year 3"): staff map it to a class.
  grade: text(50),
  // Allergies / medical needs. Health data: encrypted inside the payload, then
  // into the child's encrypted Person.notes on approval.
  medicalNotes: optionalText(1000),
})

const buildSchema = <G extends z.ZodType>(gender: G) => z.object({
  parent: z.object({
    firstName: text(100),
    lastName: text(100),
    email: emailRule,
    mobile: text(50),
  }),
  children: z.array(buildChild(gender)).min(1, "Add at least one child").max(MAX_REGISTRATION_CHILDREN),
  emergencyContact: z.object({ name: text(EMERGENCY_NAME_MAX), phone: text(50) }),
  photoConsent: z.boolean(),
  privacyConsent: z.literal(true, { error: "You must accept the privacy notice" }),
  notes: optionalText(1000),
}).superRefine((v, ctx) => {
  // Person is unique per family + name, so two people in one submission cannot share a name.
  const seen = new Set<string>([nameKey(v.parent)])
  v.children.forEach((c, i) => {
    const k = nameKey(c)
    if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["children", i, "firstName"], message: "Each child needs a different name, and a child cannot share the parent's name. Add a middle initial or nickname." })
    seen.add(k)
  })
})

export const sundaySchoolRegistrationSchema = buildSchema(strictGender)
/** Schema for rows already stored: tolerates the pre-rule null/OTHER gender. Never use for new submissions. */
export const storedSundaySchoolRegistrationSchema = buildSchema(legacyGender)

/** Payload of a new submission: gender is strictly MALE/FEMALE. Use for anything that writes. */
export type SubmittedSundaySchoolRegistrationPayload = z.infer<typeof sundaySchoolRegistrationSchema>
/** Payload as stored: may hold the pre-rule null/OTHER gender. Assignable from the submitted type. */
export type SundaySchoolRegistrationPayload = z.infer<typeof storedSundaySchoolRegistrationSchema>
