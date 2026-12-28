import { z } from "zod"
import { encrypt, decrypt } from "@/lib/crypto"
import { isRealCalendarDate, isValidEmail, EMAIL_MSG, GENDER_MSG, DATE_MSG } from "@/lib/validation"
import { PRIVACY_MSG, NO_CHILD_MSG, NO_PARENT_MSG } from "@/lib/sundaySchoolRegistrationSchema"

// Same isValidEmail the client form uses, so "mary@bad" is caught before submit.
const emailRule = z.string().trim().max(255, EMAIL_MSG).refine(isValidEmail, EMAIL_MSG)

// Public, unauthenticated endpoint — every free-text string needs a .max() bound
// so an oversized field can't drive a ~10MB encrypt + PDF-layout pass (security.md
// requires .max() on all Zod strings on public/action surfaces).

const person = z.object({
  name: z.string().trim().min(1).max(200, "Must be 200 characters or fewer"),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).nullable(),
  dateOfBirth: z.string().max(30, "Must be 30 characters or fewer").nullable(),
  email: emailRule,
  mobile: z.string().max(50, "Must be 50 characters or fewer").nullable(),
  address: z.string().trim().min(1).max(500, "Must be 500 characters or fewer"),
  suburb: z.string().trim().min(1).max(200, "Must be 200 characters or fewer"),
  state: z.string().trim().min(1).max(100, "Must be 100 characters or fewer"),
  postcode: z.string().trim().min(1).max(20, "Must be 20 characters or fewer"),
  qualificationProfession: z.string().max(500, "Must be 500 characters or fewer").nullable(),
  motherParish: z.string().max(200, "Must be 200 characters or fewer").nullable(),
  addressInIndia: z.string().max(500, "Must be 500 characters or fewer").nullable(),
  dateOfArrivalNsw: z.string().max(50, "Must be 50 characters or fewer").nullable(),
  maritalStatus: z.enum(["MARRIED", "UNMARRIED"]).nullable(),
  transferCertFurnished: z.boolean().nullable(),
})

const row = z.object({ name: z.string().trim().min(1).max(200, "Must be 200 characters or fewer"), sex: z.string().max(20, "Must be 20 characters or fewer").nullable(), dateOfBirth: z.string().max(30, "Must be 30 characters or fewer").nullable() })

export const membershipPayloadSchema = z.object({
  personal: person,
  spouse: z
    .object({ name: z.string().trim().min(1).max(200, "Must be 200 characters or fewer"), dateOfBirth: z.string().max(30, "Must be 30 characters or fewer").nullable(),
      // dateOfMarriage is converted with `new Date()` before storage; a malformed
      // string yields an Invalid Date that Prisma rejects with an unhandled 500.
      // Reject it here so a direct API caller gets a clean validation error.
      // Strict YYYY-MM-DD calendar check: a rollover like 2025-02-31 is finite
      // but new Date() silently shifts it to March.
      dateOfMarriage: z.string().max(50, "Must be 50 characters or fewer").nullable().refine((v) => v === null || isRealCalendarDate(v), DATE_MSG),
      parish: z.string().max(200, "Must be 200 characters or fewer").nullable(), working: z.boolean().nullable(), email: emailRule.nullable() })
    .nullable(),
  children: z.array(row.extend({ occupation: z.string().max(200, "Must be 200 characters or fewer").nullable(), phoneEmail: z.string().max(255, "Must be 255 characters or fewer").nullable() })).max(8, "Must have 8 entries or fewer"),
  dependents: z.array(row.extend({ relationship: z.string().max(200, "Must be 200 characters or fewer").nullable(), phoneEmail: z.string().max(255, "Must be 255 characters or fewer").nullable() })).max(8, "Must have 8 entries or fewer"),
  relativesInAustralia: z.array(z.object({ name: z.string().trim().min(1).max(200, "Must be 200 characters or fewer"), place: z.string().max(200, "Must be 200 characters or fewer").nullable(), relationship: z.string().max(200, "Must be 200 characters or fewer").nullable(), phoneEmail: z.string().max(255, "Must be 255 characters or fewer").nullable() })).max(6, "Must have 6 entries or fewer"),
  // Bounded like family.ts's MAX_MONTHLY_DUES_DOLLARS — an unbounded number
  // (e.g. 1e20) passes Zod, then overflows the Decimal(10,2) column at write
  // and throws inside an un-try/catched create(), crashing the public submit
  // action with a raw 500 instead of a clean validation error.
  // Floor is the configurable membershipMinDues, enforced in
  // submitMembershipApplication — not here, because readPayload re-validates
  // stored payloads with this schema and must stay lenient.
  subscription: z.object({ monthlyAmount: z.number().min(0).max(100_000, "Must be 100,000 or less").finite() }),
  // declaration.date is converted with `new Date()` before storage (signedDate);
  // guard the Invalid-Date crash the same way, matching family.ts's joinedDate
  // refine.
  declaration: z.object({ place: z.string().max(200, "Must be 200 characters or fewer").nullable(), date: z.string().max(50, "Must be 50 characters or fewer").nullable().refine((v) => v === null || isRealCalendarDate(v), DATE_MSG) }),
  // Overseas-field labels the applicant actually saw, stamped server-side by
  // submitMembershipApplication (client value ignored) so a later settings
  // change doesn't relabel old answers. Absent on pre- payloads.
  fieldLabels: z.object({ homeAddress: z.string().max(80, "Must be 80 characters or fewer").nullable(), arrivalDate: z.string().max(80, "Must be 80 characters or fewer").nullable() }).optional(),
})

export type MembershipPayload = z.infer<typeof membershipPayloadSchema>

// Submit-only: the form sends DOB / arrival from <input type="date"> (YYYY-MM-DD)
// or null. Without a calendar check a crafted POST could store garbage that later
// decrypts to an Invalid Date and silently drops the person off birthday lists.
// Kept off membershipPayloadSchema so readPayload still opens applications
// stored before this check existed.
export const membershipSubmitSchema = membershipPayloadSchema.superRefine((p, ctx) => {
  const dates: [string | null, (string | number)[]][] = [
    [p.personal.dateOfBirth, ["personal", "dateOfBirth"]],
    [p.personal.dateOfArrivalNsw, ["personal", "dateOfArrivalNsw"]],
    [p.spouse?.dateOfBirth ?? null, ["spouse", "dateOfBirth"]],
    ...p.children.map((c, i): [string | null, (string | number)[]] => [c.dateOfBirth, ["children", i, "dateOfBirth"]]),
    ...p.dependents.map((d, i): [string | null, (string | number)[]] => [d.dateOfBirth, ["dependents", i, "dateOfBirth"]]),
  ]
  for (const [v, path] of dates) {
    if (v !== null && !isRealCalendarDate(v)) ctx.addIssue({ code: "custom", message: DATE_MSG, path })
  }
})

/**
 * Split the form's free-text "Phone / Email" cell into a person's email and
 * mobile. Anything that is not a valid email or a phone-shaped number (at least
 * 6 digits, only digits, spaces and + ( ) -) is left out: it stays in the
 * application PDF/notes but is not written to a person record.
 */
export function splitPhoneEmail(v: string | null | undefined): { email: string | null; mobile: string | null } {
  const text = v ?? ""
  const email = firstValidEmail(text)
  const rest = (email ? text.replace(email, " ") : text).replace(/\(\s*\)/g, " ").replace(/[,;/]+/g, " ").replace(/\s+/g, " ").trim()
  const mobile = /^[\d\s+()-]+$/.test(rest) && (rest.match(/\d/g) ?? []).length >= 6 && rest.length <= 50 ? rest : null
  return { email, mobile }
}

const countAt = (s: string) => s.split("@").length - 1

/**
 * First valid email in free text. Tokens split on whitespace , ; ( ) < >. A token
 * with a phone-shaped prefix before "/" ("0412345678/kid@x.com") loses the prefix;
 * a token with several "@" ("a@x.com/b@x.com") is split on "/"; a token with a
 * stray extra "@" ("kid@x.com@y") is rejected. A "/" in a local part ("kid/test@x.com") survives.
 */
function firstValidEmail(text: string): string | null {
  for (const raw of text.split(/[\s,;()<>]+/)) {
    const token = raw.replace(/^\+?[\d-]{6,}\/(?=.*@)/, "")
    const parts = countAt(token) === 1 ? [token] : token.split("/").filter((p) => countAt(p) === 1)
    const hit = parts.find((p) => isValidEmail(p))
    if (hit) return hit
  }
  return null
}

const SECTION_LABELS: Record<string, string> = { personal: "Your", spouse: "Spouse", father: "Father", mother: "Mother", parents: "Parent", children: "Child", emergencyContact: "Emergency contact", dependents: "Dependent", relativesInAustralia: "Relative" }
/** Label for an error on a whole section (no sub-field in the path), e.g. a list that is too long. */
const SECTION_TITLES: Record<string, string> = { emergencyContact: "Emergency contact", notes: "Notes", children: "Children", parents: "Parents", dependents: "Dependents", relativesInAustralia: "Relatives in Australia" }
const FIELD_LABELS: Record<string, string> = {
  name: "Name", firstName: "First name", lastName: "Last name", gender: "Sex", dateOfBirth: "Date of birth", email: "Email", mobile: "Mobile", address: "Address", suburb: "Suburb",
  state: "State", postcode: "Postcode", qualificationProfession: "Profession", motherParish: "Mother parish",
  addressInIndia: "Address in India", dateOfArrivalNsw: "Date of arrival", maritalStatus: "Marital status",
  transferCertFurnished: "Transfer certificate", dateOfMarriage: "Date of marriage", parish: "Parish", working: "Working",
  phone: "Phone", grade: "School grade", medicalNotes: "Medical notes",
  sex: "Sex", occupation: "Occupation", phoneEmail: "Phone / Email", relationship: "Relationship", place: "Place",
  monthlyAmount: "Monthly subscription", date: "Declaration date",
  // Top-level Sunday School registration fields (no row index, no section prefix).
  privacyConsent: "Privacy consent", photoConsent: "Photo consent", children: "Children", parents: "Parents",
}


/** Plain label for a dotted payload path, e.g. "spouse.dateOfBirth" -> "Spouse date of birth". */
export function labelForPath(path: ReadonlyArray<PropertyKey>): string {
  const [section, ...rest] = path.map(String)
  if (rest.length === 0 && SECTION_TITLES[section]) return SECTION_TITLES[section]
  const field = rest.filter((k) => !/^\d+$/.test(k)).pop() ?? section
  const idx = rest.find((k) => /^\d+$/.test(k))
  // A top-level field with its own label ("privacyConsent") reads on its own, not as "Entry privacy consent".
  if (rest.length === 0 && FIELD_LABELS[section]) return FIELD_LABELS[section]
  // Sunday School child form labels the select "Gender" (membership form says "Sex"): match what the user sees.
  const fieldLabel = section === "declaration" && field === "place" ? "Place signed"
    : section === "children" && field === "gender" ? "Gender"
    : FIELD_LABELS[field] ?? "Field"
  if (section === "personal") return fieldLabel
  if (section === "subscription" || section === "declaration") return fieldLabel
  const who = SECTION_LABELS[section] ?? "Entry"
  const n = idx !== undefined ? ` ${Number(idx) + 1}` : ""
  return `${who}${n} ${fieldLabel.toLowerCase()}`.replace(/^(\w)/, (c) => c.toUpperCase())
}

const OWN_MESSAGES = new Set([EMAIL_MSG, DATE_MSG, GENDER_MSG, PRIVACY_MSG, NO_CHILD_MSG, NO_PARENT_MSG])

/**
 * First Zod issue as a public-safe message plus its dotted path. Never echoes the submitted value.
 * @param error the failed parse
 * @param opts `trustCustom`: show `custom` issue messages as written. Only pass it for a schema whose refine
 *   rules all use our own fixed messages; otherwise a `custom` issue shows "Check this value".
 */
export function firstIssueMessage(error: z.ZodError, opts: { trustCustom?: boolean } = {}): { error: string; field: string } {
  const issue = error.issues[0]
  const field = issue.path.join(".")
  const label = labelForPath(issue.path)
  // Our own messages (EMAIL_MSG, DATE_MSG, the Sunday School schema's) are plain; anything else is mapped from the issue code.
  let reason: string
  if (OWN_MESSAGES.has(issue.message) || (opts.trustCustom && issue.code === "custom")) reason = issue.message
  else if (issue.code === "too_big") reason = issue.origin === "array" ? "Too many entries" : "Too long"
  else if (issue.code === "too_small") reason = "This field is required"
  else if (issue.code === "invalid_type" && issue.input === undefined) reason = "This field is required"
  else reason = "Check this value"
  return { error: `${label}: ${reason}`, field }
}

export function encryptPayload(p: MembershipPayload): string {
  return encrypt(JSON.stringify(p))
}

export function readPayload(encrypted: string): MembershipPayload {
  // Re-validate against the schema rather than a bare `as` cast: a
  // malformed or legacy stored payload throws a clean ZodError at the boundary
  // instead of a downstream TypeError deep in the approval transaction.
  return membershipPayloadSchema.parse(JSON.parse(decrypt(encrypted)))
}

export function deriveFamilyName(p: MembershipPayload): string {
  const parts = p.personal.name.trim().split(/\s+/)
  return parts.length > 1 ? parts[parts.length - 1] : p.personal.name.trim()
}

// Configured labels for the optional overseas-address / arrival-date fields
// (stored as addressInIndia / dateOfArrivalNsw for payload compatibility).
// Blank = field hidden on the public form.
export type OverseasLabels = { homeAddressLabel: string; arrivalDateLabel: string }

// Label to show an answer under: the one stamped on the submission, else the
// current setting (pre- payloads were all collected under the one
// hardcoded label, now a configurable setting), else a generic label.
export function overseasFieldLabels(p: MembershipPayload, s: OverseasLabels): { homeAddress: string; arrivalDate: string } {
  return {
    homeAddress: p.fieldLabels?.homeAddress || s.homeAddressLabel || "Home-country address",
    arrivalDate: p.fieldLabels?.arrivalDate || s.arrivalDateLabel || "Date of arrival",
  }
}

// One "Relatives in Australia" line: name plus whichever of place/relationship/
// contact were supplied.
function formatRelativeLine(r: { name: string; place: string | null; relationship: string | null; phoneEmail: string | null }): string {
  let line = `  - ${r.name}`
  if (r.place) line += `, ${r.place}`
  if (r.relationship) line += ` (${r.relationship})`
  if (r.phoneEmail) line += ` — ${r.phoneEmail}`
  return line
}

/**
 * Build the intake notes block stored on the family and shown on the review page.
 * Returns "" when the form supplied none of the note-worthy fields, so callers
 * can skip the empty "--- Membership form (intake) ---" header.
 * @param p validated membership payload
 * @param labels configured overseas-field labels
 */
export function buildNotesBlock(p: MembershipPayload, labels: OverseasLabels): string {
  const L: string[] = []
  const pe = p.personal
  const ol = overseasFieldLabels(p, labels)
  if (pe.qualificationProfession) L.push(`Qualification/Profession: ${pe.qualificationProfession}`)
  if (pe.addressInIndia) L.push(`${ol.homeAddress}: ${pe.addressInIndia}`)
  if (pe.dateOfArrivalNsw) L.push(`${ol.arrivalDate}: ${pe.dateOfArrivalNsw}`)
  if (pe.transferCertFurnished != null) L.push(`Transfer certificate/NOC furnished: ${pe.transferCertFurnished ? "Yes" : "No"}`)
  if (p.spouse?.parish) L.push(`Spouse's church: ${p.spouse.parish}`)
  if (p.relativesInAustralia.length) {
    L.push("Relatives in Australia:")
    for (const r of p.relativesInAustralia) L.push(formatRelativeLine(r))
  }
  return L.length ? ["--- Membership form (intake) ---", ...L].join("\n") : ""
}

// Office-use signature line on the membership PDF + print page. Uses the
// configured welcome-letter signer title (e.g. "Vicar"); generic fallback.
export function officeSignatureLabel(title: string): string {
  return `Signature of the ${title.trim() || "Minister"}`
}
