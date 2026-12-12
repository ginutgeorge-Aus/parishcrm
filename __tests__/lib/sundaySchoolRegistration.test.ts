/** @jest-environment node */
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))

import { encryptRegistrationPayload, readRegistrationPayload, buildChildNotes } from "@/lib/sundaySchoolRegistration"
import { sundaySchoolRegistrationSchema, MAX_REGISTRATION_CHILDREN } from "@/lib/sundaySchoolRegistrationSchema"

const child = { firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", gender: null, grade: "Year 2", medicalNotes: null }
const valid = {
  parent: { firstName: "Pat", lastName: "Example", email: "pat@example.com", mobile: "0400 000 000" },
  children: [child],
  emergencyContact: { name: "Alex Example", phone: "0400 000 001" },
  photoConsent: true,
  privacyConsent: true,
  notes: null,
}

describe("sundaySchoolRegistrationSchema", () => {
  it("accepts a complete submission", () => {
    expect(sundaySchoolRegistrationSchema.safeParse(valid).success).toBe(true)
  })

  it.each([
    ["no children", { ...valid, children: [] }],
    ["too many children", { ...valid, children: Array.from({ length: MAX_REGISTRATION_CHILDREN + 1 }, () => child) }],
    ["impossible date of birth", { ...valid, children: [{ ...child, dateOfBirth: "2018-02-31" }] }],
    ["future date of birth", { ...valid, children: [{ ...child, dateOfBirth: "2999-01-01" }] }],
    ["date of birth before 1900", { ...valid, children: [{ ...child, dateOfBirth: "1800-01-01" }] }],
    ["malformed date of birth", { ...valid, children: [{ ...child, dateOfBirth: "04/03/2018" }] }],
    ["bad parent email", { ...valid, parent: { ...valid.parent, email: "pat@bad" } }],
    ["missing mobile", { ...valid, parent: { ...valid.parent, mobile: "" } }],
    ["missing grade", { ...valid, children: [{ ...child, grade: " " }] }],
    ["privacy not accepted", { ...valid, privacyConsent: false }],
    ["oversized medical note", { ...valid, children: [{ ...child, medicalNotes: "x".repeat(1001) }] }],
    ["unknown gender", { ...valid, children: [{ ...child, gender: "X" }] }],
  ])("rejects %s", (_name, input) => {
    expect(sundaySchoolRegistrationSchema.safeParse(input).success).toBe(false)
  })

  it("trims names and turns a blank optional note into null", () => {
    const r = sundaySchoolRegistrationSchema.parse({ ...valid, parent: { ...valid.parent, firstName: "  Pat " }, notes: "   " })
    expect(r.parent.firstName).toBe("Pat")
    expect(r.notes).toBeNull()
  })
})

describe("payload encryption round trip", () => {
  it("never leaves plaintext in the stored string and reads back equal", () => {
    const p = sundaySchoolRegistrationSchema.parse(valid)
    const stored = encryptRegistrationPayload(p)
    expect(stored.startsWith("enc:")).toBe(true)
    expect(readRegistrationPayload(stored)).toEqual(p)
  })

  it("rejects a tampered payload at the boundary", () => {
    expect(() => readRegistrationPayload('enc:{"parent":{}}')).toThrow()
  })
})

describe("buildChildNotes", () => {
  it("records grade, medical note, photo consent and parent note", () => {
    const p = sundaySchoolRegistrationSchema.parse({ ...valid, notes: "Picks up at 11" })
    const text = buildChildNotes(p, { ...p.children[0], medicalNotes: "Peanut allergy" })
    expect(text).toContain("school grade: Year 2")
    expect(text).toContain("Allergies / medical: Peanut allergy")
    expect(text).toContain("Photo consent: yes")
    expect(text).toContain("Parent note: Picks up at 11")
  })

  it("omits the medical line when there is none", () => {
    const p = sundaySchoolRegistrationSchema.parse({ ...valid, photoConsent: false })
    const text = buildChildNotes(p, p.children[0])
    expect(text).not.toContain("Allergies")
    expect(text).toContain("Photo consent: no")
  })
})
