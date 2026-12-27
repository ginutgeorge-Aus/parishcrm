/** @jest-environment node */
// Real-Postgres rollback test for approving a Sunday School parent registration (#1206). The mocked
// suite only shows that every failure path throws inside the transaction callback; this runs the real
// approval, makes it fail AFTER the family and people were written (placement into a class that does
// not exist), and checks Postgres rolled every write back: no family, no person, registration still
// PENDING. Opt-in: runs only with INTEGRATION_DB=1 against a migrated, disposable database (see
// docs/integration-tests.md); skipped in the normal `npm test` run.

// Module scope: keeps this file's top-level names out of the shared global script scope.
export {}

jest.mock("server-only", () => ({}))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/featureFlags", () => ({ featureGuard: jest.fn().mockResolvedValue(null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn(), unstable_cache: (fn: () => unknown) => fn }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))

const RUN = process.env.INTEGRATION_DB === "1"
jest.setTimeout(60_000)

;(RUN ? describe : describe.skip)("sunday school approval rollback (real Postgres)", () => {
  let prisma: typeof import("@/lib/prisma").prisma
  let approve: typeof import("@/lib/actions/sundaySchoolRegistration").approveSundaySchoolRegistration
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const surname = `Rollback${tag}`
  let regId: number | undefined

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    ;({ approveSundaySchoolRegistration: approve } = await import("@/lib/actions/sundaySchoolRegistration"))
    const { encryptRegistrationPayload } = await import("@/lib/sundaySchoolRegistration")
    const { encrypt, hmacEmail, hmacMobile } = await import("@/lib/crypto")
    const { sundaySchoolRegistrationSchema } = await import("@/lib/sundaySchoolRegistrationSchema")
    const user = await prisma.user.create({
      data: { name: "Rollback test admin", email: `rollback-ss-${tag}@example.com`, passwordHash: "x", role: "ADMIN" },
    })
    const { auth } = jest.requireMock("@/auth") as { auth: jest.Mock }
    auth.mockResolvedValue({ user: { id: String(user.id), role: "ADMIN" } })
    const payload = sundaySchoolRegistrationSchema.parse({
      father: { firstName: "Pat", lastName: surname, email: `pat-${tag}@example.com`, mobile: "0400000000" },
      mother: { firstName: "Maya", lastName: surname, email: `maya-${tag}@example.com`, mobile: "0400000009" },
      children: [{ firstName: "Sam", lastName: surname, dateOfBirth: "2018-03-04", gender: "MALE", grade: "Year 2", medicalNotes: null }],
      address: { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" },
      emergencyContact: { name: "Alex Example", phone: "0400000001" },
      photoConsent: true, privacyConsent: true, notes: null,
    })
    regId = (await prisma.sundaySchoolRegistration.create({
      data: {
        payload: encryptRegistrationPayload(payload), parentName: `Pat ${surname}`, childCount: 1,
        email: encrypt(payload.parents[0].email), emailHash: hmacEmail(payload.parents[0].email),
        mobile: encrypt(payload.parents[0].mobile), mobileHash: hmacMobile(payload.parents[0].mobile),
      },
    })).id
  })

  afterAll(async () => {
    if (!prisma) return
    // Prisma drops an undefined filter, so an unguarded delete would wipe every registration.
    if (regId !== undefined) await prisma.sundaySchoolRegistration.deleteMany({ where: { id: regId } })
    await prisma.person.deleteMany({ where: { lastName: surname } })
    await prisma.family.deleteMany({ where: { name: surname } })
    await prisma.$disconnect()
  })

  it("a failed approval leaves no family, person or claimed status", async () => {
    const res = await approve(regId as number, { mode: "create" }, [{ childIndex: 0, classId: 2_000_000_000 }])
    expect(res).toMatchObject({ error: expect.stringContaining("no longer available") })
    expect(await prisma.family.count({ where: { name: surname } })).toBe(0)
    expect(await prisma.person.count({ where: { lastName: surname } })).toBe(0)
    const reg = await prisma.sundaySchoolRegistration.findUniqueOrThrow({ where: { id: regId as number } })
    expect(reg.status).toBe("PENDING")
    expect(reg.linkedFamilyId).toBeNull()
    expect(reg.reviewedById).toBeNull()
  })
})
