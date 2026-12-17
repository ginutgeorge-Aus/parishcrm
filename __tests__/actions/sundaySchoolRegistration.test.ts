/** @jest-environment node */

jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.9" })) }))
jest.mock("@/lib/turnstile", () => ({ verifyTurnstile: jest.fn() }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn() }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/familyFields", () => ({ encryptFamilyFields: jest.fn() }))
jest.mock("@/lib/sundaySchoolYearLock", () => ({ lockLiveClass: jest.fn() }))
jest.mock("@/lib/auditGuard", () => ({ logAuditGuardedTx: jest.fn().mockResolvedValue(undefined), auditTxErrorResult: jest.fn(() => null) }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  hmacEmail: jest.fn((v: string) => `hash:${v.trim().toLowerCase()}`),
  hmacMobile: jest.fn((v: string) => `mhash:${v.trim()}`),
}))

const tx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 5 }]),
  family: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  person: { findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  sundaySchoolClass: { findMany: jest.fn() },
  sundaySchoolEnrolment: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  sundaySchoolRegistration: { updateMany: jest.fn(), update: jest.fn() },
}
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolRegistration: { create: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    person: { findMany: jest.fn() },
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { featureGuard } from "@/lib/featureFlags"
import { verifyTurnstile } from "@/lib/turnstile"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { lockLiveClass } from "@/lib/sundaySchoolYearLock"
import { logAuditGuardedTx } from "@/lib/auditGuard"
import { PUBLIC_FEATURE_OFF_MESSAGE } from "@/lib/features"
import { currentSchoolYear } from "@/lib/sundaySchool"
import { encryptRegistrationPayload, readRegistrationPayload } from "@/lib/sundaySchoolRegistration"
import { sundaySchoolRegistrationSchema } from "@/lib/sundaySchoolRegistrationSchema"
import {
  submitSundaySchoolRegistration, approveSundaySchoolRegistration, rejectSundaySchoolRegistration, findRegistrationMatches,
} from "@/lib/actions/sundaySchoolRegistration"

const YEAR = currentSchoolYear()
const mockAuth = auth as jest.Mock
const regDb = prisma.sundaySchoolRegistration as unknown as Record<string, jest.Mock>

const payload = {
  father: { firstName: "Pat", lastName: "Example", email: "Pat@Example.com", mobile: "0400000000" },
  mother: { firstName: "Maya", lastName: "Example", email: "Maya@Example.com", mobile: "0400000009" },
  children: [
    { firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", gender: null, grade: "Year 2", medicalNotes: "Peanut allergy" },
    { firstName: "Kim", lastName: "Example", dateOfBirth: "2020-05-06", gender: "FEMALE", grade: "Prep", medicalNotes: null },
  ],
  emergencyContact: { name: "Alex Example", phone: "0400000001" },
  photoConsent: true,
  privacyConsent: true,
  notes: null,
}
const stored = () => encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse(payload))

beforeEach(() => {
  jest.clearAllMocks()
  ;(featureGuard as jest.Mock).mockResolvedValue(null)
  ;(verifyTurnstile as jest.Mock).mockResolvedValue(true)
  ;(dbRateLimit as jest.Mock).mockResolvedValue(true)
  ;(lockLiveClass as jest.Mock).mockResolvedValue("ok")
  tx.sundaySchoolEnrolment.findUnique.mockResolvedValue(null)
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
  tx.sundaySchoolRegistration.updateMany.mockResolvedValue({ count: 1 })
  tx.person.updateMany.mockResolvedValue({ count: 1 })
  tx.family.findFirst.mockResolvedValue(null)
  tx.family.create.mockResolvedValue({ id: 50 })
  tx.person.findMany.mockResolvedValue([])
  // Stable ids by who is being created (a Once queue would leak between tests).
  tx.person.create.mockReset()
  tx.person.create.mockImplementation(async ({ data }: { data: { firstName: string } }) => ({ id: { Pat: 1, Maya: 2, Sam: 11, Kim: 12 }[data.firstName] ?? 99 }))
  tx.sundaySchoolClass.findMany.mockResolvedValue([{ id: 3, year: YEAR }])
  regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: stored(), linkedFamilyId: null })
})

describe("submitSundaySchoolRegistration", () => {
  it("stores a PENDING row with encrypted contact fields and no plaintext child data", async () => {
    const res = await submitSundaySchoolRegistration({ payload, turnstileToken: "t" })
    expect(res).toMatchObject({ success: expect.stringContaining("received") })
    const data = regDb.create.mock.calls[0][0].data
    expect(data).toMatchObject({
      email: "enc:Pat@Example.com", emailHash: "hash:pat@example.com", mobile: "enc:0400000000",
      parentName: "Pat Example", childCount: 2,
    })
    expect(data.payload).toMatch(/^enc:/)
    // Child details live only inside the encrypted payload column, never in another column.
    const { payload: _payload, ...columns } = data
    expect(JSON.stringify(columns)).not.toContain("Peanut")
    expect(JSON.stringify(columns)).not.toContain("2018-03-04")
    expect(JSON.stringify(columns)).not.toContain("Sam")
  })

  it("refuses a submit with the mother missing, labelled by parent, and burns no Turnstile token", async () => {
    const { mother: _mother, ...onlyFather } = payload
    const res = await submitSundaySchoolRegistration({ payload: onlyFather, turnstileToken: "t" })
    expect(res).toMatchObject({ field: "mother", error: expect.stringContaining("Mother") })
    expect(verifyTurnstile).not.toHaveBeenCalled()
    expect(regDb.create).not.toHaveBeenCalled()
  })

  it("refuses a submit in the old single-parent shape", async () => {
    const { father, mother: _mother, ...rest } = payload
    expect(await submitSundaySchoolRegistration({ payload: { ...rest, parent: father } })).toMatchObject({ field: "father" })
    expect(regDb.create).not.toHaveBeenCalled()
  })

  it("stores the father as the primary contact and both parents inside the encrypted payload only", async () => {
    await submitSundaySchoolRegistration({ payload, turnstileToken: "t" })
    const data = regDb.create.mock.calls[0][0].data
    expect(data.parentName).toBe("Pat Example")
    expect(data.emailHash).toBe("hash:pat@example.com")
    expect(JSON.stringify({ ...data, payload: undefined })).not.toContain("Maya")
    expect(readRegistrationPayload(data.payload).parents.map((x) => x.firstName)).toEqual(["Pat", "Maya"])
  })

  it("returns a generic failure and writes nothing when the honeypot is filled", async () => {
    expect(await submitSundaySchoolRegistration({ payload, website: "http://spam" })).toEqual({ error: "Submission failed" })
    expect(regDb.create).not.toHaveBeenCalled()
  })

  it("uses the public wording while the feature is off", async () => {
    ;(featureGuard as jest.Mock).mockResolvedValue({ error: "This feature is turned off." })
    expect(await submitSundaySchoolRegistration({ payload })).toEqual({ error: PUBLIC_FEATURE_OFF_MESSAGE })
    expect(regDb.create).not.toHaveBeenCalled()
  })

  it("rejects an invalid payload with a field path and does not burn the Turnstile token", async () => {
    const res = await submitSundaySchoolRegistration({ payload: { ...payload, children: [] } })
    expect(res).toMatchObject({ field: "children" })
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })

  it("rejects a failed Turnstile check", async () => {
    ;(verifyTurnstile as jest.Mock).mockResolvedValue(false)
    expect(await submitSundaySchoolRegistration({ payload })).toEqual({ error: "Verification failed. Please try again." })
    expect(regDb.create).not.toHaveBeenCalled()
  })

  const KEY = "00000000-0000-4000-8000-000000000001"

  it("stores the idempotency key on the new row", async () => {
    regDb.findUnique.mockResolvedValue(null)
    await submitSundaySchoolRegistration({ payload, turnstileToken: "t", idempotencyKey: KEY })
    expect(regDb.findUnique).toHaveBeenCalledWith({ where: { idempotencyKey: KEY }, select: { emailHash: true } })
    expect(regDb.create.mock.calls[0][0].data.idempotencyKey).toBe(KEY)
  })

  it("stores no key when the client sent none", async () => {
    await submitSundaySchoolRegistration({ payload, turnstileToken: "t" })
    expect(regDb.findUnique).not.toHaveBeenCalled()
    expect(regDb.create.mock.calls[0][0].data.idempotencyKey).toBeNull()
  })

  it("answers a retry with the first success, without a second row, Turnstile check or quota use", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:pat@example.com" })
    const res = await submitSundaySchoolRegistration({ payload, turnstileToken: "spent", idempotencyKey: KEY })
    expect(res).toMatchObject({ success: expect.stringContaining("received") })
    expect(regDb.create).not.toHaveBeenCalled()
    expect(verifyTurnstile).not.toHaveBeenCalled()
    expect(dbRateLimit).not.toHaveBeenCalled()
  })

  it("does not treat a key held by a different email as a retry", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:someone@else.com" })
    await submitSundaySchoolRegistration({ payload, turnstileToken: "t", idempotencyKey: KEY })
    expect(regDb.create).toHaveBeenCalledTimes(1)
  })

  it("still stores a submit whose key is held by another email, without the key", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:someone@else.com" })
    regDb.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }))
    const res = await submitSundaySchoolRegistration({ payload, turnstileToken: "t", idempotencyKey: KEY })
    expect(res).toMatchObject({ success: expect.stringContaining("received") })
    expect(regDb.create).toHaveBeenCalledTimes(2)
    expect(regDb.create.mock.calls[1][0].data.idempotencyKey).toBeNull()
  })

  it("treats a unique-key race on create as already stored", async () => {
    regDb.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ emailHash: "hash:pat@example.com" })
    regDb.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }))
    const res = await submitSundaySchoolRegistration({ payload, turnstileToken: "t", idempotencyKey: KEY })
    expect(res).toMatchObject({ success: expect.stringContaining("received") })
  })

  it("rethrows other create failures, and a P2002 when no key was sent", async () => {
    regDb.create.mockRejectedValueOnce(new Error("db down"))
    await expect(submitSundaySchoolRegistration({ payload, turnstileToken: "t", idempotencyKey: KEY })).rejects.toThrow()
    regDb.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }))
    await expect(submitSundaySchoolRegistration({ payload, turnstileToken: "t" })).rejects.toThrow()
  })

  it("rejects a malformed idempotency key", async () => {
    const res = await submitSundaySchoolRegistration({ payload, idempotencyKey: "short key!" })
    expect(res).toHaveProperty("error")
    expect(regDb.create).not.toHaveBeenCalled()
  })

  it("stops at the per-email quota", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await submitSundaySchoolRegistration({ payload })).toEqual({ error: "Too many submissions. Please try again later." })
    expect(regDb.create).not.toHaveBeenCalled()
  })
})

describe("approveSundaySchoolRegistration", () => {
  it("creates the family, parent and children, and enrols only the placed child", async () => {
    const res = await approveSundaySchoolRegistration(9, { mode: "create" }, [
      { childIndex: 0, classId: 3 }, { childIndex: 1, classId: null },
    ])
    expect(res).toEqual({ success: "Registration approved", familyId: 50 })
    expect(tx.family.create).toHaveBeenCalledTimes(1)
    // father + mother + 2 children
    expect(tx.person.create).toHaveBeenCalledTimes(4)
    const parent = tx.person.create.mock.calls[0][0].data
    expect(parent).toMatchObject({ firstName: "Pat", role: "HEAD", classification: "VISITOR", email: "enc:Pat@Example.com" })
    expect(tx.person.create.mock.calls[1][0].data).toMatchObject({
      firstName: "Maya", role: "SPOUSE", classification: "VISITOR", email: "enc:Maya@Example.com", mobile: "enc:0400000009", emailConsent: false,
    })
    const kid = tx.person.create.mock.calls[2][0].data
    expect(kid).toMatchObject({ role: "CHILD", classification: "STUDENT" })
    // grade/photo in general notes; health only in the role-gated pastoral field. Both encrypted.
    expect(kid.notes).toMatch(/^enc:/)
    expect(kid.notes).not.toContain("Peanut")
    expect(kid.pastoralNotes).toMatch(/^enc:.*Peanut allergy/)
    expect(parent).toMatchObject({ emailConsent: false })
    expect(lockLiveClass).toHaveBeenCalledWith(tx, 3)
    expect(tx.sundaySchoolEnrolment.create).toHaveBeenCalledTimes(1)
    expect(tx.sundaySchoolEnrolment.create).toHaveBeenCalledWith({ data: { classId: 3, personId: 11, year: YEAR } })
    expect(logAuditGuardedTx).toHaveBeenCalledWith(tx, 7, "SS_REGISTRATION_APPROVED", "SundaySchoolRegistration", 9, expect.objectContaining({ mode: "create", placed: 1 }))
  })

  it("approves a registration stored before two parents were collected (single `parent`) with one parent", async () => {
    const { father, mother: _mother, ...rest } = payload
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...rest, parent: father })), linkedFamilyId: null })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ success: "Registration approved", familyId: 50 })
    // Pat + 2 children, no second parent invented.
    expect(tx.person.create.mock.calls.map((c) => c[0].data.firstName)).toEqual(["Pat", "Sam", "Kim"])
    expect(tx.person.create.mock.calls[0][0].data.role).toBe("HEAD")
  })

  it("does not duplicate either parent when both are already in the family", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD" },
      { id: 103, firstName: "maya", lastName: "EXAMPLE", archivedAt: null, role: "SPOUSE" },
    ])
    await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
    expect(tx.person.create.mock.calls.map((c) => c[0].data.firstName)).toEqual(["Sam", "Kim"])
  })

  it("stops when the mother's name matches a child already in the family", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([{ id: 105, firstName: "Maya", lastName: "Example", archivedAt: null, role: "CHILD" }])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("same name as a child") })
    expect(tx.person.create).not.toHaveBeenCalled()
  })

  it("merges into an existing family without duplicating a parent or child already there", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "pat", lastName: "EXAMPLE", archivedAt: null, role: "HEAD" },
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD" },
    ])
    const res = await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [{ childIndex: 0, classId: 3 }])
    // A matched child is named in the result so the reviewer knows an existing record was updated.
    expect(res).toEqual({ success: "Registration approved. Existing child updated: Sam Example.", familyId: 42 })
    expect(tx.family.create).not.toHaveBeenCalled()
    // Pat and Sam are already there; Maya and Kim are new
    expect(tx.person.create).toHaveBeenCalledTimes(2)
    expect(tx.person.create.mock.calls.map((c) => c[0].data.firstName)).toEqual(["Maya", "Kim"])
    // The family already has a head, so Maya joins as the spouse.
    expect(tx.person.create.mock.calls[0][0].data.role).toBe("SPOUSE")
    expect(tx.sundaySchoolEnrolment.create).toHaveBeenCalledWith({ data: { classId: 3, personId: 101, year: YEAR } })
  })

  it("adds the submitted details to a matched child, keeping what is already on the record", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD", notes: "enc:Lives nearby", pastoralNotes: null, dateOfBirth: null, emergencyContactName: null, emergencyContactPhone: null },
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: "enc:Old note", pastoralNotes: "enc:Prayer request", dateOfBirth: "enc:2018-03-04", emergencyContactName: "enc:Gran", emergencyContactPhone: null },
    ])
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...payload, notes: "Picks up at 11" })), linkedFamilyId: null })
    await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
    const sam = tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 101)?.[0].data
    expect(sam.notes).toMatch(/^enc:Old note\n\nSunday School registration — school grade: Year 2/)
    expect(sam.pastoralNotes).toMatch(/^enc:Prayer request\n\nAllergies \/ medical .*Peanut allergy$/)
    // The stored contact (Gran) is not the submitted one (Alex): Alex's phone must not be attached to Gran.
    expect(sam).not.toHaveProperty("emergencyContactName")
    expect(sam).not.toHaveProperty("emergencyContactPhone")
    expect(sam).not.toHaveProperty("dateOfBirth")
    // The matched parent keeps their notes and gains the parent's message.
    const pat = tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 100)?.[0].data
    expect(pat.notes).toBe("enc:Lives nearby\n\nSunday School registration note: Picks up at 11")
  })

  it.each([
    ["both fields empty: fills name and phone", null, null, { emergencyContactName: "enc:Alex Example", emergencyContactPhone: "enc:0400000001" }, []],
    ["same contact name, phone empty: fills the phone", "enc: alex EXAMPLE ", null, { emergencyContactPhone: "enc:0400000001" }, ["emergencyContactName"]],
    ["same contact phone, name empty: fills the name", null, "enc:0400 000 001", { emergencyContactName: "enc:Alex Example" }, ["emergencyContactPhone"]],
    ["different phone, name empty: keeps the stored contact", null, "enc:0499999999", {}, ["emergencyContactName", "emergencyContactPhone"]],
  ])("emergency contact on a matched child — %s", async (_label, name, phone, expected, absent) => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: null, pastoralNotes: null, dateOfBirth: null, emergencyContactName: name, emergencyContactPhone: phone },
    ])
    await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
    const sam = tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 101)?.[0].data
    expect(sam).toMatchObject(expected)
    for (const k of absent as string[]) expect(sam).not.toHaveProperty(k)
  })

  it("treats a stored timestamp for the same day as the same date of birth", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: null, pastoralNotes: null, dateOfBirth: "enc:2018-03-04T00:00:00.000Z", emergencyContactName: null, emergencyContactPhone: null },
    ])
    const res = await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
    expect(res).toMatchObject({ familyId: 42 })
    const sam = tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 101)?.[0].data
    expect(sam).not.toHaveProperty("dateOfBirth")
  })

  it("refuses a stored timestamp on a different day", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: null, pastoralNotes: null, dateOfBirth: "enc:2016-01-01T00:00:00.000Z", emergencyContactName: null, emergencyContactPhone: null },
    ])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, []))
      .toMatchObject({ error: expect.stringContaining("different date of birth") })
    expect(tx.person.updateMany).not.toHaveBeenCalled()
  })

  it("refuses to merge a child into a same-named child with a different date of birth", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: null, pastoralNotes: null, dateOfBirth: "enc:2016-01-01", emergencyContactName: null, emergencyContactPhone: null },
    ])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [{ childIndex: 0, classId: 3 }]))
      .toMatchObject({ error: expect.stringContaining("different date of birth") })
    expect(tx.sundaySchoolEnrolment.create).not.toHaveBeenCalled()
    expect(tx.person.updateMany).not.toHaveBeenCalled()
  })

  it("stops when a matched child's notes would grow past the person-edit limit", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD", notes: `enc:${"x".repeat(1990)}`, pastoralNotes: null, dateOfBirth: null, emergencyContactName: null, emergencyContactPhone: null },
    ])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("too long") })
    expect(tx.person.updateMany).not.toHaveBeenCalled()
  })

  it("moving an already enrolled child resets enrolledAt; the same class is left alone", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD" },
      { id: 101, firstName: "Sam", lastName: "Example", archivedAt: null, role: "CHILD" },
      { id: 102, firstName: "Kim", lastName: "Example", archivedAt: null, role: "CHILD" },
    ])
    tx.sundaySchoolEnrolment.findUnique.mockImplementation(async ({ where }: { where: { personId_year: { personId: number } } }) =>
      ({ classId: where.personId_year.personId === 101 ? 8 : 3 }))
    await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [{ childIndex: 0, classId: 3 }, { childIndex: 1, classId: 3 }])
    expect(tx.sundaySchoolEnrolment.update).toHaveBeenCalledTimes(1)
    expect(tx.sundaySchoolEnrolment.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { personId_year: { personId: 101, year: YEAR } },
      data: { classId: 3, enrolledAt: expect.any(Date) },
    }))
    expect(tx.sundaySchoolEnrolment.create).not.toHaveBeenCalled()
  })

  it("does not enrol an adult who shares a child's name; it stops with a clear message", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD" },
      { id: 103, firstName: "Sam", lastName: "Example", archivedAt: null, role: "OTHER" },
    ])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [{ childIndex: 0, classId: 3 }]))
      .toMatchObject({ error: expect.stringContaining("same name") })
    expect(tx.sundaySchoolEnrolment.create).not.toHaveBeenCalled()
  })

  it("stops with a clear message when an archived person already holds a child's name", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD" },
      { id: 103, firstName: "Maya", lastName: "Example", archivedAt: null, role: "SPOUSE" },
      { id: 104, firstName: "Sam", lastName: "Example", archivedAt: new Date(), role: "CHILD" },
    ])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("archived person") })
    expect(tx.person.create).not.toHaveBeenCalled()
  })

  it("stops when the parent's name matches a child already in the family, instead of skipping the parent", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([{ id: 105, firstName: "Pat", lastName: "Example", archivedAt: null, role: "CHILD" }])
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("same name") })
    expect(tx.person.create).not.toHaveBeenCalled()
  })

  it("stops instead of picking one adult when two share the parent's name and a note must be filed", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([
      { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD", notes: null, pastoralNotes: null, dateOfBirth: null, emergencyContactName: null, emergencyContactPhone: null },
      { id: 106, firstName: "PAT", lastName: "Example", archivedAt: null, role: "OTHER", notes: null, pastoralNotes: null, dateOfBirth: null, emergencyContactName: null, emergencyContactPhone: null },
    ])
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...payload, notes: "Picks up at 11" })), linkedFamilyId: null })
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("share the parent's name") })
    expect(tx.person.updateMany).not.toHaveBeenCalled()
    expect(tx.person.create).not.toHaveBeenCalled()
  })

  it("tells the reviewer when the target family no longer exists", async () => {
    tx.family.findUnique.mockResolvedValue(null)
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("no longer exists") })
  })

  it("takes the same per-child enrolment locks as enrolChildren before placing", async () => {
    await approveSundaySchoolRegistration(9, { mode: "create" }, [{ childIndex: 0, classId: 3 }])
    const sql = tx.$queryRaw.mock.calls.map((c) => (c[0] as string[]).join("?"))
    expect(sql.some((q) => q.includes("pg_advisory_xact_lock("))).toBe(true)
    expect(sql.some((q) => q.includes('"SundaySchoolEnrolment"') && q.includes("FOR UPDATE"))).toBe(true)
    const adv = tx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join("?").includes("pg_advisory_xact_lock("))
    expect(adv?.[1]).toBe(String(YEAR * 2147483648 + 11))
  })

  it("refuses a class from another school year even if it is live and unlocked", async () => {
    tx.sundaySchoolClass.findMany.mockResolvedValue([{ id: 3, year: YEAR + 1 }])
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [{ childIndex: 0, classId: 3 }])).toMatchObject({ error: expect.stringContaining("no longer available") })
    expect(tx.sundaySchoolEnrolment.create).not.toHaveBeenCalled()
  })

  it("runs the approval with a long transaction timeout", async () => {
    await approveSundaySchoolRegistration(9, { mode: "create" }, [])
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000, maxWait: 10_000 })
  })

  it("adds a new parent as OTHER when the target family already has a head", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: null })
    tx.person.findMany.mockResolvedValue([{ id: 100, firstName: "Chris", lastName: "Example", archivedAt: null, role: "HEAD" }])
    await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
    expect(tx.person.create.mock.calls[0][0].data.role).toBe("OTHER")
  })

  it("refuses to merge into an archived family", async () => {
    tx.family.findUnique.mockResolvedValue({ archivedAt: new Date() })
    expect(await approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])).toMatchObject({ error: expect.stringContaining("archived") })
  })

  it("refuses a placement into an archived or missing class", async () => {
    ;(lockLiveClass as jest.Mock).mockResolvedValue("gone")
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [{ childIndex: 0, classId: 3 }])).toMatchObject({ error: expect.stringContaining("no longer available") })
  })

  it("refuses a placement into a locked school year", async () => {
    ;(lockLiveClass as jest.Mock).mockResolvedValue("locked")
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [{ childIndex: 0, classId: 3 }])).toMatchObject({ error: expect.stringContaining("no longer available") })
  })

  it("loses cleanly to a concurrent reviewer", async () => {
    tx.sundaySchoolRegistration.updateMany.mockResolvedValue({ count: 0 })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ error: "This registration has already been reviewed." })
    expect(tx.family.create).not.toHaveBeenCalled()
  })

  it("tells the reviewer when the stored payload cannot be read", async () => {
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: "enc:{not json", linkedFamilyId: null })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toMatchObject({ error: expect.stringContaining("could not be read") })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("is idempotent for an already approved registration", async () => {
    regDb.findUnique.mockResolvedValue({ id: 9, status: "APPROVED", payload: stored(), linkedFamilyId: 50 })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ success: "Already approved", familyId: 50 })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("refuses a rejected registration", async () => {
    regDb.findUnique.mockResolvedValue({ id: 9, status: "REJECTED", payload: stored(), linkedFamilyId: null })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toMatchObject({ error: expect.stringContaining("already been reviewed") })
  })

  it.each([
    ["a child index out of range", [{ childIndex: 2, classId: null }]],
    ["the same child twice", [{ childIndex: 0, classId: null }, { childIndex: 0, classId: 3 }]],
  ])("rejects %s", async (_n, placements) => {
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, placements)).toEqual({ error: "Invalid placements" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it.each(["VIEWER", "TEACHER", "AUDITOR", "EVENT_ORGANISER", "HEADMASTER"])("refuses role %s", async (role) => {
    mockAuth.mockResolvedValue({ user: { role, id: "7" } })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ error: "Unauthorized" })
    expect(regDb.findUnique).not.toHaveBeenCalled()
  })

  it("refuses an unauthenticated caller and a non-id argument", async () => {
    mockAuth.mockResolvedValue(null)
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ error: "Unauthorized" })
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    expect(await approveSundaySchoolRegistration({ not: "an id" } as never, { mode: "create" }, [])).toMatchObject({ error: expect.any(String) })
    expect(regDb.findUnique).not.toHaveBeenCalled()
  })

  it("stops while the feature is off", async () => {
    ;(featureGuard as jest.Mock).mockResolvedValue({ error: "This feature is turned off." })
    expect(await approveSundaySchoolRegistration(9, { mode: "create" }, [])).toEqual({ error: "This feature is turned off." })
    expect(regDb.findUnique).not.toHaveBeenCalled()
  })
})

describe("rejectSundaySchoolRegistration", () => {
  it("marks a pending registration rejected and stores the note encrypted", async () => {
    regDb.findUnique.mockResolvedValue({ status: "PENDING" })
    tx.sundaySchoolRegistration.updateMany.mockResolvedValue({ count: 1 })
    expect(await rejectSundaySchoolRegistration(9, " duplicate ")).toEqual({ success: "Registration rejected" })
    expect(tx.sundaySchoolRegistration.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 9, status: "PENDING" },
      data: expect.objectContaining({ status: "REJECTED", reviewNote: "enc:duplicate" }),
    }))
    expect(logAuditGuardedTx).toHaveBeenCalledWith(tx, 7, "SS_REGISTRATION_REJECTED", "SundaySchoolRegistration", 9, { hasNote: true })
  })

  it("will not reject one already reviewed", async () => {
    regDb.findUnique.mockResolvedValue({ status: "APPROVED" })
    expect(await rejectSundaySchoolRegistration(9)).toMatchObject({ error: expect.stringContaining("already been reviewed") })
  })

  it("is editors only (no Headmaster)", async () => {
    mockAuth.mockResolvedValue({ user: { role: "HEADMASTER", id: "7" } })
    expect(await rejectSundaySchoolRegistration(9)).toEqual({ error: "Unauthorized" })
  })
})

describe("findRegistrationMatches", () => {
  it("searches the submitted surname, not the tail of parentName, for a multi-word given name", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    const enc = encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...payload, father: { ...payload.father, firstName: "Mary Jane", lastName: "Smith" } }))
    regDb.findUnique.mockResolvedValue({ emailHash: null, mobileHash: null, parentName: "Mary Jane Smith", payload: enc })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await findRegistrationMatches(9)
    const surnames = (prisma.person.findMany as jest.Mock).mock.calls.map((c) => c[0].where.lastName).filter(Boolean)
    // Father's surname first, then the mother's (a different surname from his).
    expect(surnames).toEqual([{ equals: "Smith", mode: "insensitive" }, { equals: "Example", mode: "insensitive" }])
  })

  it("also matches on the mother's email and mobile, not only the father's", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "7" } })
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:pat@example.com", mobileHash: "mhash:0400000000", parentName: "Pat Example", payload: stored() })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await findRegistrationMatches(9)
    const wheres = (prisma.person.findMany as jest.Mock).mock.calls.map((c) => c[0].where)
    expect(wheres.filter((w) => w.emailHash).map((w) => w.emailHash)).toEqual(["hash:pat@example.com", "hash:maya@example.com"])
    expect(wheres.filter((w) => w.mobileHash).map((w) => w.mobileHash)).toEqual(["mhash:0400000000", "mhash:0400000009"])
  })

  it.each(["VIEWER", "HEADMASTER"])("returns nothing to %s", async (role) => {
    mockAuth.mockResolvedValue({ user: { role, id: "7" } })
    expect(await findRegistrationMatches(9)).toEqual([])
    expect(regDb.findUnique).not.toHaveBeenCalled()
  })

  it("matches by blind index then surname and de-duplicates families", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:pat@example.com", mobileHash: "mhash:0400000000", parentName: "Pat Example" })
    const hit = { familyId: 42, family: { name: "Example", _count: { people: 3 } } }
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([hit])
    expect(await findRegistrationMatches(9)).toEqual([{ familyId: 42, familyName: "Example", reason: "email", memberCount: 3 }])
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where).toMatchObject({ emailHash: "hash:pat@example.com", archivedAt: null })
  })

  it("falls back to everything after the first name when the payload is unreadable, in a stable order", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: null, mobileHash: null, parentName: "Ana de Silva", payload: "enc:{not json" })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await findRegistrationMatches(9)
    const call = (prisma.person.findMany as jest.Mock).mock.calls[0][0]
    expect(call.where.lastName).toEqual({ equals: "de Silva", mode: "insensitive" })
    expect(call.orderBy).toEqual({ id: "asc" })
  })
})

describe("approval hardening (review round 4)", () => {
  const merge = () => approveSundaySchoolRegistration(9, { mode: "merge", familyId: 42 }, [])
  const pat = { id: 100, firstName: "Pat", lastName: "Example", archivedAt: null, role: "HEAD" }
  const child = (id: number, firstName: string, dob: string | null, extra: object = {}) =>
    ({ id, firstName, lastName: "Example", archivedAt: null, role: "CHILD", dateOfBirth: dob ? `enc:${dob}` : null, notes: null, pastoralNotes: null, ...extra })

  beforeEach(() => tx.family.findUnique.mockResolvedValue({ archivedAt: null }))

  it("keeps a given name and surname apart in the match key", async () => {
    const { personNameKey } = await import("@/lib/sundaySchoolRegistrationSchema")
    expect(personNameKey("Jo|Lee", "Tan")).not.toBe(personNameKey("Jo", "Lee|Tan"))
    expect(personNameKey(" JO ", "Tan")).toBe(personNameKey("jo", " tan"))
  })

  it("picks the case-variant twin with the submitted date of birth, whatever the row order", async () => {
    tx.person.findMany.mockResolvedValue([pat, child(101, "SAM", "2015-01-01"), child(102, "Sam", "2018-03-04")])
    expect(await merge()).toMatchObject({ success: expect.stringContaining("Sam Example") })
    expect(tx.person.updateMany.mock.calls.map((c) => c[0].where.id)).toEqual([102])
  })

  it("stops when two same-name children cannot be told apart, instead of letting row order choose", async () => {
    tx.person.findMany.mockResolvedValue([pat, child(101, "SAM", null), child(102, "Sam", null)])
    expect(await merge()).toMatchObject({ error: expect.stringContaining("tell them apart") })
    expect(tx.person.updateMany).not.toHaveBeenCalled()
  })

  it("aborts when a matched person was edited after approval read them", async () => {
    const seen = new Date("2026-12-01T00:00:00Z")
    tx.person.findMany.mockResolvedValue([pat, child(101, "Sam", "2018-03-04", { updatedAt: seen })])
    tx.person.updateMany.mockResolvedValue({ count: 0 })
    expect(await merge()).toMatchObject({ error: expect.stringContaining("edited while approving") })
    expect(tx.person.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 101, updatedAt: seen } }))
  })

  it("does not match emergency contacts on phones with no digits", async () => {
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...payload, emergencyContact: { name: "Alex Example", phone: "N/A" } })), linkedFamilyId: null })
    tx.person.findMany.mockResolvedValue([pat, child(101, "Sam", "2018-03-04", { emergencyContactPhone: "enc:unknown" })])
    await merge()
    expect(tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 101)?.[0].data).not.toHaveProperty("emergencyContactName")
  })

  it("leaves an unreadable stored emergency contact alone and refuses to overwrite unreadable notes", async () => {
    const { decrypt } = jest.requireMock("@/lib/crypto") as { decrypt: jest.Mock }
    const real = decrypt.getMockImplementation()!
    decrypt.mockImplementation((v: string) => { if (v.includes("BAD")) throw new Error("bad key"); return real(v) })
    try {
      tx.person.findMany.mockResolvedValue([pat, child(101, "Sam", "2018-03-04", { emergencyContactName: "enc:BAD", notes: null })])
      expect(await merge()).toMatchObject({ success: expect.any(String) })
      expect(tx.person.updateMany.mock.calls.find((c) => c[0].where.id === 101)?.[0].data).not.toHaveProperty("emergencyContactName")
      tx.person.updateMany.mockClear()
      tx.person.findMany.mockResolvedValue([pat, child(101, "Sam", "2018-03-04", { notes: "enc:BAD" })])
      expect(await merge()).toMatchObject({ error: expect.stringContaining("could not be read") })
      expect(tx.person.updateMany).not.toHaveBeenCalled()
    } finally {
      decrypt.mockImplementation(real)
    }
  })

  it("keeps a generated family name within the family edit limit", async () => {
    const long = "L".repeat(100)
    regDb.findUnique.mockResolvedValue({ id: 9, status: "PENDING", payload: encryptRegistrationPayload(sundaySchoolRegistrationSchema.parse({ ...payload, father: { ...payload.father, firstName: "F".repeat(100), lastName: long } })), linkedFamilyId: null })
    tx.family.findFirst.mockResolvedValue({ id: 1 }) // every candidate taken until the counter form
    tx.family.findFirst.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce({ id: 1 }).mockResolvedValue(null)
    await approveSundaySchoolRegistration(9, { mode: "create" }, [])
    const name = (tx.family.findFirst.mock.calls.at(-1)?.[0] as { where: { name: string } }).where.name
    expect(name.length).toBeLessThanOrEqual(200)
    expect(name.endsWith(" (2)")).toBe(true)
  })

  it("asks for distinct families on the surname lookup, so one family cannot fill the cap", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: null, mobileHash: null, parentName: "Pat Smith", payload: "enc:{not json" })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await findRegistrationMatches(9)
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0]).toMatchObject({ distinct: ["familyId"], take: 10 })
  })

  it("runs the mobile lookup and lists a shared family once with the higher-priority reason", async () => {
    regDb.findUnique.mockResolvedValue({ emailHash: "hash:p", mobileHash: "mhash:1", parentName: "Pat Example", payload: "enc:{not json" })
    const shared = { familyId: 1, family: { name: "Shared", _count: { people: 2 } } }
    const mobileOnly = { familyId: 2, family: { name: "Mobile", _count: { people: 1 } } }
    ;(prisma.person.findMany as jest.Mock).mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.emailHash ? [shared] : where.mobileHash ? [shared, mobileOnly] : [])
    expect(await findRegistrationMatches(9)).toEqual([
      { familyId: 1, familyName: "Shared", reason: "email", memberCount: 2 },
      { familyId: 2, familyName: "Mobile", reason: "mobile", memberCount: 1 },
    ])
  })

  it("takes the enrolment advisory lock, then the row lock, before reading the placement", async () => {
    const order: string[] = []
    tx.$queryRaw.mockImplementation(async (q: string[]) => {
      const sql = q.join("?")
      if (sql.includes("pg_advisory_xact_lock(")) order.push("advisory")
      else if (sql.includes('"SundaySchoolEnrolment"')) order.push("row")
      return [{ id: 5 }]
    })
    tx.sundaySchoolEnrolment.findUnique.mockImplementation(async () => { order.push("read"); return null })
    await approveSundaySchoolRegistration(9, { mode: "create" }, [{ childIndex: 0, classId: 3 }])
    expect(order.slice(0, 3)).toEqual(["advisory", "row", "read"])
  })
})
