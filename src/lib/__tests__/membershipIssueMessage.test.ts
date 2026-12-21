/** @jest-environment node */
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => v), decrypt: jest.fn((v: string) => v) }))

import { firstIssueMessage, labelForPath } from "@/lib/membership"
import { sundaySchoolRegistrationSchema } from "@/lib/sundaySchoolRegistrationSchema"

const parent = { firstName: "A", lastName: "B", email: "a@example.com", mobile: "0400000000" }
const base = {
  parents: [parent],
  children: [{ firstName: "C", lastName: "D", dateOfBirth: "2018-01-01", gender: "MALE", grade: "Prep", medicalNotes: "" }],
  address: { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" },
  emergencyContact: { name: "E", phone: "0400000001" },
  photoConsent: true,
  privacyConsent: true,
  notes: null,
}

/**
 * First public message for a payload that fails the Sunday School schema.
 * @param payload submitted payload
 */
function issueFor(payload: unknown) {
  const r = sundaySchoolRegistrationSchema.safeParse(payload)
  if (r.success) throw new Error("expected failure")
  return firstIssueMessage(r.error, { trustCustom: true })
}

describe("firstIssueMessage for Sunday School top-level fields", () => {
  it("shows the schema's own privacy message under a plain label", () => {
    expect(issueFor({ ...base, privacyConsent: false })).toEqual({ error: "Privacy consent: You must accept the privacy notice", field: "privacyConsent" })
  })

  it("labels an empty children list with the schema's own message", () => {
    expect(issueFor({ ...base, children: [] })).toEqual({ error: "Children: Add at least one child", field: "children" })
  })

  it("shows the schema's own message for a duplicate name and an unrealistic date of birth", () => {
    expect(issueFor({ ...base, children: [{ ...base.children[0], firstName: "A", lastName: "B" }] }).error).toMatch(/^Child 1 first name: Each child needs a different name/)
    expect(issueFor({ ...base, children: [{ ...base.children[0], dateOfBirth: "2999-01-01" }] }).error).toBe("Child 1 date of birth: Enter a realistic date of birth")
  })

  it("keeps existing labels for nested paths", () => {
    expect(labelForPath(["spouse", "dateOfBirth"])).toBe("Spouse date of birth")
    expect(labelForPath(["personal", "name"])).toBe("Name")
  })

  it("labels the photo consent field", () => {
    expect(labelForPath(["photoConsent"])).toBe("Photo consent")
  })
})
