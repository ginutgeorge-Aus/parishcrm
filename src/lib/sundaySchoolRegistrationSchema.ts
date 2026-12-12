// Client-safe: no server-only imports, so the public form can use MAX_REGISTRATION_CHILDREN.
import { z } from "zod"
import { isRealCalendarDate, isValidEmail, EMAIL_MSG } from "@/lib/validation"

/** Most children one submission may carry (bounds the encrypt + review-screen work). */
export const MAX_REGISTRATION_CHILDREN = 6

const DATE_MSG = "Enter a valid date"
const emailRule = z.string().trim().max(255, EMAIL_MSG).refine(isValidEmail, EMAIL_MSG)
const text = (max: number) => z.string().trim().min(1, "This field is required").max(max, "Too long")
const optionalText = (max: number) =>
  z.string().trim().max(max, "Too long").nullable().transform((v) => (v ? v : null))

/** Not in the future (a day of slack for time zones) and not before 1900. */
function plausibleBirthDate(ymd: string): boolean {
  return ymd >= "1900-01-01" && ymd <= new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
}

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

export const sundaySchoolRegistrationSchema = z.object({
  parent: z.object({
    firstName: text(100),
    lastName: text(100),
    email: emailRule,
    mobile: text(50),
  }),
  children: z.array(child).min(1, "Add at least one child").max(MAX_REGISTRATION_CHILDREN),
  emergencyContact: z.object({ name: text(200), phone: text(50) }),
  photoConsent: z.boolean(),
  privacyConsent: z.literal(true, { error: "You must accept the privacy notice" }),
  notes: optionalText(1000),
})

export type SundaySchoolRegistrationPayload = z.infer<typeof sundaySchoolRegistrationSchema>
