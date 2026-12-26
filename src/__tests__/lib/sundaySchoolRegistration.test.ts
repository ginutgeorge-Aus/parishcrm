/** @jest-environment node */
// Real AES-GCM on purpose: a mocked crypto would let a plaintext regression pass these security tests.
import { encryptRegistrationPayload, readRegistrationPayload, buildChildNotes, buildChildHealthNotes } from "@/lib/sundaySchoolRegistration"
import { firstIssueMessage } from "@/lib/membership"
import { sundaySchoolRegistrationSchema, storedSundaySchoolRegistrationSchema, MAX_REGISTRATION_CHILDREN } from "@/lib/sundaySchoolRegistrationSchema"

const child = { firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", gender: "MALE" as const, grade: "Year 2", medicalNotes: null }
const valid = {
  father: { firstName: "Pat", lastName: "Example", email: "pat@example.com", mobile: "0400 000 000" },
  mother: { firstName: "Maya", lastName: "Example", email: "maya@example.com", mobile: "0400 000 009" },
  children: [child],
  address: { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" },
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
    ["two children with the same name", { ...valid, children: [child, { ...child, dateOfBirth: "2019-01-01" }] }],
    ["a child with the parent's name", { ...valid, children: [{ ...child, firstName: " pat ", lastName: "EXAMPLE" }] }],
    ["date of birth before 1900", { ...valid, children: [{ ...child, dateOfBirth: "1800-01-01" }] }],
    ["malformed date of birth", { ...valid, children: [{ ...child, dateOfBirth: "04/03/2018" }] }],
    ["bad father email", { ...valid, father: { ...valid.father, email: "pat@bad" } }],
    ["bad mother email", { ...valid, mother: { ...valid.mother, email: "maya@bad" } }],
    ["missing mother", { ...valid, mother: undefined }],
    ["missing mother mobile", { ...valid, mother: { ...valid.mother, mobile: "" } }],
    ["a child with the mother's name", { ...valid, children: [{ ...child, firstName: "maya", lastName: "Example" }] }],
    ["both parents with one name", { ...valid, mother: { ...valid.mother, firstName: "PAT", lastName: "example" } }],
    ["missing father mobile", { ...valid, father: { ...valid.father, mobile: "" } }],
    ["missing grade", { ...valid, children: [{ ...child, grade: " " }] }],
    ["privacy not accepted", { ...valid, privacyConsent: false }],
    ["oversized medical note", { ...valid, children: [{ ...child, medicalNotes: "x".repeat(1001) }] }],
    ["unknown gender", { ...valid, children: [{ ...child, gender: "X" }] }],
    ["blank gender", { ...valid, children: [{ ...child, gender: null }] }],
    ["gender OTHER", { ...valid, children: [{ ...child, gender: "OTHER" }] }],
  ])("rejects %s", (_name, input) => {
    expect(sundaySchoolRegistrationSchema.safeParse(input).success).toBe(false)
  })

  it("trims names and turns a blank optional note into null", () => {
    const r = sundaySchoolRegistrationSchema.parse({ ...valid, father: { ...valid.father, firstName: "  Pat " }, notes: "   " })
    expect(r.parents[0].firstName).toBe("Pat")
    expect(r.notes).toBeNull()
  })
})

describe("legacy single-parent payloads (stored before two parents were collected)", () => {
  const { father, mother: _mother, ...rest } = valid
  const legacy = { ...rest, parent: father }

  it("normalises a single `parent` to one entry in `parents`", () => {
    const r = sundaySchoolRegistrationSchema.parse(legacy)
    expect(r.parents).toEqual([{ firstName: "Pat", lastName: "Example", email: "pat@example.com", mobile: "0400 000 000" }])
    expect(r).not.toHaveProperty("parent")
  })

  it("reads an old encrypted row back, as it was stored then", () => {
    const { encrypt } = jest.requireActual("@/lib/crypto") as { encrypt: (v: string) => string }
    const p = readRegistrationPayload(encrypt(JSON.stringify(legacy)))
    expect(p.parents).toHaveLength(1)
    expect(p.parents[0].firstName).toBe("Pat")
    expect(p.children).toHaveLength(1)
  })

  it("keeps the duplicate-name check against the single parent", () => {
    expect(sundaySchoolRegistrationSchema.safeParse({ ...legacy, children: [{ ...child, firstName: "pat" }] }).success).toBe(false)
  })

  it("still rejects an empty or malformed legacy parent", () => {
    expect(sundaySchoolRegistrationSchema.safeParse({ ...rest, parent: {} }).success).toBe(false)
  })

  it("a re-saved (normalised) payload reads back equal", () => {
    const p = sundaySchoolRegistrationSchema.parse(legacy)
    expect(readRegistrationPayload(encryptRegistrationPayload(p))).toEqual(p)
  })
})

describe("two-parent payloads", () => {
  it("orders parents father then mother", () => {
    expect(sundaySchoolRegistrationSchema.parse(valid).parents.map((x) => x.firstName)).toEqual(["Pat", "Maya"])
  })

  it("accepts the same surname for both parents", () => {
    expect(sundaySchoolRegistrationSchema.safeParse(valid).success).toBe(true)
  })
})

describe("duplicate-name error message", () => {
  it("shows the real reason and a field label, not 'Check this value'", () => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, children: [{ ...child, firstName: "Pat", lastName: "Example" }] })
    if (r.success) throw new Error("expected failure")
    const { error } = firstIssueMessage(r.error, { trustCustom: true })
    expect(error).toMatch(/^Child 1 first name: Each child needs a different name/)
  })
})

describe("gender error message", () => {
  it.each([["OTHER"], [null]])("shows the selection prompt for gender %s", (gender) => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, children: [{ ...child, gender }] })
    if (r.success) throw new Error("expected failure")
    expect(firstIssueMessage(r.error).error).toBe("Child 1 gender: Select male or female")
  })
})

describe("section labels", () => {
  it("names the parent and emergency contact sections", () => {
    const { father, mother: _mother, ...rest } = valid
    // A legacy single `parent` normalises to `parents[0]`, labelled "Parent".
    const parent = sundaySchoolRegistrationSchema.safeParse({ ...rest, parent: { ...father, mobile: "" } })
    const emergency = sundaySchoolRegistrationSchema.safeParse({ ...valid, emergencyContact: { name: "Alex", phone: "" } })
    if (parent.success || emergency.success) throw new Error("expected failure")
    expect(firstIssueMessage(parent.error).error).toBe("Parent 1 mobile: This field is required")
    expect(firstIssueMessage(emergency.error).error).toBe("Emergency contact phone: This field is required")
  })
})

describe("consent and children labels", () => {
  it("shows the privacy notice message for an unticked privacy box", () => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, privacyConsent: false })
    if (r.success) throw new Error("expected failure")
    expect(firstIssueMessage(r.error).error).toBe("Privacy consent: You must accept the privacy notice")
  })
  it("shows the schema message for an empty children list", () => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, children: [] })
    if (r.success) throw new Error("expected failure")
    expect(firstIssueMessage(r.error).error).toBe("Children: Add at least one child")
  })
  it("labels the photo consent field", () => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, photoConsent: "yes" })
    if (r.success) throw new Error("expected failure")
    expect(firstIssueMessage(r.error).error).toMatch(/^Photo consent: /)
  })
})

describe("custom issue messages", () => {
  it("are shown only when the caller opts in", () => {
    const r = sundaySchoolRegistrationSchema.safeParse({ ...valid, children: [{ ...child, firstName: "Pat", lastName: "Example" }] })
    if (r.success) throw new Error("expected failure")
    expect(firstIssueMessage(r.error).error).toMatch(/: Check this value$/)
    expect(firstIssueMessage(r.error, { trustCustom: true }).error).toMatch(/Each child needs a different name/)
  })
})

describe("custom issue messages are static", () => {
  it("never echo submitted values (trustCustom shows them verbatim)", () => {
    const S = "ZZSENTINEL"
    const r = sundaySchoolRegistrationSchema.safeParse({
      ...valid,
      parent: { firstName: S, lastName: S, email: "zz@example.com", mobile: S },
      children: [{ ...child, firstName: S, lastName: S, grade: S }, { ...child, firstName: S, lastName: S, grade: S }],
      emergencyContact: { name: S, phone: S },
      notes: S,
    })
    if (r.success) throw new Error("expected failure")
    const custom = r.error.issues.filter((i) => i.code === "custom")
    expect(custom.length).toBeGreaterThan(0)
    for (const i of custom) expect(i.message).not.toContain(S)
  })
})

describe("payload encryption round trip", () => {
  it("still reads a pending registration stored before gender became required", () => {
    const legacy = { ...valid, children: [{ ...child, gender: null }, { ...child, firstName: "Kim", gender: "OTHER" }] }
    const stored = encryptRegistrationPayload(legacy as never)
    expect(readRegistrationPayload(stored).children.map((c) => c.gender)).toEqual([null, "OTHER"])
  })

  it("leaves no plaintext in the stored string and reads back equal", () => {
    const p = sundaySchoolRegistrationSchema.parse({ ...valid, children: [{ ...child, medicalNotes: "Peanut allergy" }] })
    const stored = encryptRegistrationPayload(p)
    // Markers hold characters base64 never emits (space, quote, @, -), so random ciphertext cannot contain them by chance.
    for (const secret of ["Peanut allergy", '"Sam"', "pat@example.com", "2018-03-04"]) expect(stored).not.toContain(secret)
    expect(readRegistrationPayload(stored)).toEqual(p)
  })

  it("rejects a tampered ciphertext (authenticated encryption)", () => {
    const stored = encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse(valid))
    const flipped = stored.slice(0, -4) + (stored.endsWith("AAAA") ? "BBBB" : "AAAA")
    expect(() => readRegistrationPayload(flipped)).toThrow()
  })

  it("rejects a validly encrypted but malformed payload at the boundary", () => {
    const { encrypt } = jest.requireActual("@/lib/crypto") as { encrypt: (v: string) => string }
    expect(() => readRegistrationPayload(encrypt('{"parent":{}}'))).toThrow()
  })
})

describe("buildChildNotes / buildChildHealthNotes", () => {
  it("general notes hold grade and photo consent but never health or the parent note", () => {
    const p = sundaySchoolRegistrationSchema.parse({ ...valid, notes: "Picks up at 11" })
    const text = buildChildNotes(p, { ...p.children[0], medicalNotes: "Peanut allergy" })
    expect(text).toContain("school grade: Year 2")
    expect(text).toContain("Photo consent: yes")
    expect(text).not.toContain("Peanut")
    expect(text).not.toContain("Picks up")
  })

  it("photo consent no", () => {
    const p = sundaySchoolRegistrationSchema.parse({ ...valid, photoConsent: false })
    expect(buildChildNotes(p, p.children[0])).toContain("Photo consent: no")
  })

  it("health notes carry the medical text, or null when none", () => {
    expect(buildChildHealthNotes({ ...child, medicalNotes: "Peanut allergy" })).toContain("Peanut allergy")
    expect(buildChildHealthNotes(child)).toBeNull()
  })
})

describe("home address", () => {
  it("is required on a new submission", () => {
    const { address: _a, ...noAddress } = valid as Record<string, unknown>
    expect(sundaySchoolRegistrationSchema.safeParse(noAddress).success).toBe(false)
  })
  it.each([
    ["a blank street", { street: " " }],
    ["a blank suburb", { suburb: "" }],
    ["a non-AU state", { state: "CA" }],
    ["a 3-digit postcode", { postcode: "200" }],
    ["a lettered postcode", { postcode: "20AB" }],
  ])("rejects %s", (_n, patch) => {
    const address = { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000", ...patch }
    expect(sundaySchoolRegistrationSchema.safeParse({ ...valid, address }).success).toBe(false)
  })
  it("reads a registration stored before the address was collected", () => {
    const { address: _a, ...old } = valid as Record<string, unknown>
    const r = storedSundaySchoolRegistrationSchema.safeParse(old)
    expect(r.success).toBe(true)
  })
})
