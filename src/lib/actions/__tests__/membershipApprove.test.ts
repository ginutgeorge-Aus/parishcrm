/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { approveMembershipApplication, rejectMembershipApplication } from "@/lib/actions/membership"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"

jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  hmacSuburb: jest.fn((v: string) => `shash:${v.trim().toLowerCase()}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  hmacEmail: jest.fn((v: string) => `hash:${v.trim().toLowerCase()}`),
  hmacMobile: jest.fn((v: string) => `mhash:${v.trim()}`),
}))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/membershipSettings", () => ({ getMembershipSettings: jest.fn().mockResolvedValue({ parishFields: false, minDues: null }) }))
jest.mock("@/lib/letterSettings", () => ({ getLetterSettings: jest.fn().mockResolvedValue({ signerTitle: "" }) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    membershipApplication: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

const payload = {
  personal: { name: "John Miller", gender: "MALE", dateOfBirth: "1980-01-02", email: "john@example.com", mobile: "0400111222",
    address: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000", qualificationProfession: "Engineer",
    motherParish: "Grace", addressInIndia: "Chennai", dateOfArrivalNsw: "2015-03-01", maritalStatus: "MARRIED", transferCertFurnished: true },
  spouse: { name: "Mary Miller", dateOfBirth: "1982-05-06", dateOfMarriage: "2005-06-07", parish: "Grace", working: true, email: "mary@example.com" },
  children: [{ name: "Anna Miller", sex: "F", dateOfBirth: "2010-01-01", occupation: null, phoneEmail: null }],
  dependents: [],
  relativesInAustralia: [{ name: "Sam", place: "Sydney", relationship: "Brother", phoneEmail: "sam@x.com" }],
  subscription: { monthlyAmount: 80 },
  declaration: { place: "Springfield", date: "2026-07-09" },
}

const adminSession = { user: { id: "9", role: "ADMIN" } }

function makeApp(over: Record<string, unknown> = {}) {
  return { id: 1, status: "PENDING", payload: JSON.stringify(payload), monthlyDues: "80", linkedFamilyId: null, ...over }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue(adminSession)
})

describe("approveMembershipApplication — create", () => {
  it("creates a family (unique name) + all persons with encrypted PII and mapped columns", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      family: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 5 }) },
      person: { createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))

    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ success: "Application approved", familyId: expect.any(Number) })

    const fam = tx.family.create.mock.calls[0][0].data
    expect(fam.name).toBe("Miller")
    expect(fam.address).toBe("enc:1 Example St") // encrypted
    expect(fam.notes).toBeUndefined() // AUD-5-09: VIEWER-visible notes stay clear of the intake block
    expect(fam.intakeNotes).toContain("enc:") // staff-only intake block, encrypted
    expect(fam.monthlyDues).toBe("80")
    expect(fam.joinedDate).toBeInstanceOf(Date) // approval date = membership start
    // Sydney calendar date at UTC midnight (storage convention), not the raw instant
    expect(fam.joinedDate.getTime() % 86_400_000).toBe(0)

    expect(tx.person.createMany).toHaveBeenCalledTimes(1)   // one batched insert
    const persons = tx.person.createMany.mock.calls[0][0].data
    expect(persons).toHaveLength(3) // HEAD + SPOUSE + 1 CHILD
    const head = persons[0]
    expect(head).toMatchObject({ firstName: "John", lastName: "Miller", role: "HEAD", gender: "MALE", profession: "enc:Engineer", motherParish: "Grace", maritalStatus: "enc:MARRIED" })
    expect(head.email).toBe("enc:john@example.com")
    expect(head.emailHash).toBe("hash:john@example.com")
    expect(head.dateOfBirth).toBe("enc:1980-01-02")
    expect(head.mobile).toBe("enc:0400111222")
    expect(head.mobileHash).toBe("mhash:0400111222") // blind index set on approve

    // Atomic claim flips status; final update only links the family.
    expect(tx.membershipApplication.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 1, status: "PENDING" },
      data: { status: "APPROVED", reviewedById: 9 },
    })
    expect(tx.membershipApplication.update.mock.calls[0][0].data).toEqual({ linkedFamilyId: 5 })
    // Audit row is written on the same tx, after the link.
    expect(logAuditTx).toHaveBeenCalledWith(tx, 9, "MEMBERSHIP_APPROVED", "MembershipApplication", 1, { mode: "create", familyId: 5 })
  })

  it("rolls the approval back and returns the audit error when the in-transaction audit write fails", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      family: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 5 }) },
      person: { createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await approveMembershipApplication(1, { mode: "create" })).toEqual({ error: AUDIT_FAILED_ERROR })
  })

  it("disambiguates a colliding family name", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const findFirst = jest.fn()
      .mockResolvedValueOnce({ id: 2 }) // "Miller" taken
      .mockResolvedValueOnce(null) // "John Miller" free
    const tx = {
      family: { findFirst, create: jest.fn().mockResolvedValue({ id: 6 }) },
      person: { createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))

    await approveMembershipApplication(1, { mode: "create" })
    expect(tx.family.create.mock.calls[0][0].data.name).toBe("John Miller")
  })
})

describe("approveMembershipApplication — merge", () => {
  it("fills only blank family fields, appends notes, and adds only missing persons", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      family: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, address: "enc:existing", suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, intakeNotes: "enc:old note" }),
        update: jest.fn().mockResolvedValue({}),
      },
      person: {
        findMany: jest.fn().mockResolvedValue([{ firstName: "John", lastName: "Miller" }]), // HEAD already present
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))

    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ success: "Application approved", familyId: expect.any(Number) })

    const patch = tx.family.update.mock.calls[0][0].data
    expect(patch.address).toBeUndefined() // existing kept
    expect(patch.suburb).toBe("enc:Sampletown") // blank filled + encrypted
    expect(patch.state).toBe("enc:NSW")
    expect(patch.monthlyDues).toBe("80")
    // existing (encrypted) note is decrypted, appended, and re-encrypted
    expect(patch.notes).toBeUndefined() // AUD-5-09: public notes untouched
    expect(patch.intakeNotes.startsWith("enc:")).toBe(true) // stored encrypted at rest
    expect(patch.intakeNotes.replace(/^enc:/, "").startsWith("old note\n\n")).toBe(true) // appended, not clobbered

    expect(tx.person.createMany).toHaveBeenCalledTimes(1)
    expect(tx.person.createMany.mock.calls[0][0].data).toHaveLength(2) // SPOUSE + CHILD (HEAD skipped)
  })

  it("keeps the whole appended intake block: intakeNotes is not form-edited, so it is never cut (AUD-5-12)", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      family: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, address: null, suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, intakeNotes: `enc:${"x".repeat(1990)}`, archivedAt: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      person: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    const stored = tx.family.update.mock.calls[0][0].data.intakeNotes.replace(/^enc:/, "")
    expect(stored.length).toBeGreaterThan(2000)
    expect(stored.startsWith("x".repeat(1990))).toBe(true)
  })

  it("returns a clear error when two people share a name (AUD-5-11)", async () => {
    const dup = { ...payload, children: [{ name: "John Miller", sex: "M", dateOfBirth: "2010-01-01", occupation: null, phoneEmail: null }] }
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp({ payload: JSON.stringify(dup) }))
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ error: expect.stringContaining("Duplicate member name") })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("does not reject names that differ only by case: the DB unique is case-sensitive (AUD-5-11)", async () => {
    const variant = { ...payload, children: [{ name: "john miller", sex: "M", dateOfBirth: "2010-01-01", occupation: null, phoneEmail: null }] }
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp({ payload: JSON.stringify(variant) }))
    ;(prisma.$transaction as jest.Mock).mockResolvedValue(9)
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).not.toEqual({ error: expect.stringContaining("Duplicate member name") })
    expect(prisma.$transaction).toHaveBeenCalled()
  })

  function mergeTx(existing: Array<{ firstName: string; lastName: string; role: string }>) {
    return {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      family: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, address: null, suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, notes: null, archivedAt: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      person: { findMany: jest.fn().mockResolvedValue(existing), createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
  }
  const rolesAdded = (tx: ReturnType<typeof mergeTx>) =>
    Object.fromEntries((tx.person.createMany.mock.calls[0][0].data as Array<{ firstName: string; role: string }>).map((d) => [d.firstName, d.role]))

  it("adds the applicant as OTHER and the spouse as OTHER when the family already has an active HEAD and SPOUSE", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([
      { firstName: "Paul", lastName: "Other", role: "HEAD" },
      { firstName: "Pam", lastName: "Other", role: "SPOUSE" },
    ])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(rolesAdded(tx)).toEqual({ John: "OTHER", Mary: "OTHER", Anna: "CHILD" })
  })

  it("locks the target family row before reading it, so concurrent merges serialise", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    const [sql, id] = tx.$queryRaw.mock.calls[0] as unknown as [string[], number]
    expect(sql.join("?")).toContain('FROM "Family" WHERE id = ? FOR UPDATE')
    expect(id).toBe(7)
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.family.findUnique.mock.invocationCallOrder[0])
  })

  it("keeps HEAD and SPOUSE when the family has no active HEAD or SPOUSE", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([{ firstName: "Kid", lastName: "Other", role: "CHILD" }])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(rolesAdded(tx)).toEqual({ John: "HEAD", Mary: "SPOUSE", Anna: "CHILD" })
  })

  it("returns the family id so the caller can link to it", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([])
    ;(tx.family.findUnique as jest.Mock).mockResolvedValue({ id: 7, name: "Other", address: null, suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, notes: null, archivedAt: null })
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    expect(await approveMembershipApplication(1, { mode: "merge", familyId: 7 })).toEqual({ success: "Application approved", familyId: 7 })
  })

  it("does not let an ARCHIVED same-name person suppress creating the active member", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    // no ACTIVE persons; a different-name archived one exists (loaded, but must not suppress or block)
    const findMany = jest.fn().mockResolvedValue([{ firstName: "Zed", lastName: "Other", role: "CHILD", archivedAt: new Date() }])
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      family: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, address: null, suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, notes: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      person: { findMany, createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))

    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ success: "Application approved", familyId: expect.any(Number) })

    // Archived rows are loaded but never counted as "already present"...
    // ...the lookup now also loads archived rows (to detect exact-name collisions) but filters them out by archivedAt.
    // ...so the applicant (HEAD) is created, not silently dropped as "already present".
    expect(tx.person.createMany.mock.calls[0][0].data).toHaveLength(3) // HEAD + SPOUSE + CHILD
  })

  it("returns a clear error when a seed exactly matches an ARCHIVED member of the target family", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([{ firstName: "Mary", lastName: "Miller", role: "SPOUSE", archivedAt: new Date() } as never])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ error: expect.stringContaining("Mary Miller is archived in that family") })
    expect(tx.person.createMany).not.toHaveBeenCalled()
    expect(prisma.$transaction).toHaveBeenCalledTimes(1) // not retried as a concurrency error
  })

  it("does not advise restoring an archived SPOUSE when an active SPOUSE already holds the role", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([
      { firstName: "Mary", lastName: "Miller", role: "SPOUSE", archivedAt: new Date() } as never,
      { firstName: "Sue", lastName: "Miller", role: "SPOUSE", archivedAt: null } as never,
    ])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ error: expect.stringContaining("would duplicate a Head or Spouse role") })
    expect(r).toEqual({ error: expect.not.stringContaining("Restore them first") })
  })

  it("does not advise restoring two archived holders of the same HEAD role when no active member holds it", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([
      { firstName: "John", lastName: "Miller", role: "HEAD", archivedAt: new Date() } as never,
      { firstName: "Mary", lastName: "Miller", role: "HEAD", archivedAt: new Date() } as never,
    ])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ error: expect.stringContaining("would duplicate a Head or Spouse role") })
    expect(r).toEqual({ error: expect.not.stringContaining("Restore them first") })
  })

  it("does not block on an archived member whose name differs only in case (DB unique is case-sensitive)", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([{ firstName: "mary", lastName: "miller", role: "SPOUSE", archivedAt: new Date() } as never])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    expect(await approveMembershipApplication(1, { mode: "merge", familyId: 7 })).toEqual({ success: "Application approved", familyId: 7 })
  })

  it("inserts a seed whose name differs only in case from an ACTIVE member (DB unique is case-sensitive)", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = mergeTx([{ firstName: "john", lastName: "miller", role: "CHILD", archivedAt: null } as never])
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    const names = (tx.person.createMany as jest.Mock).mock.calls[0][0].data.map((d: { firstName: string }) => d.firstName)
    expect(names).toContain("John")
  })

  it("refuses to merge into an archived family", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      family: {
        findUnique: jest.fn().mockResolvedValue({ id: 7, archivedAt: new Date("2020-01-01"), address: null, suburb: null, state: null, postcode: null, marriageDate: null, monthlyDues: null, notes: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      person: { findMany: jest.fn(), createMany: jest.fn() },
      membershipApplication: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))

    const r = await approveMembershipApplication(1, { mode: "merge", familyId: 7 })
    expect(r).toEqual({ error: "That family is archived — restore it before merging, or create a new family." })
    expect(tx.family.update).not.toHaveBeenCalled()
    expect(tx.person.createMany).not.toHaveBeenCalled()
  })
})

describe("guards", () => {
  it.each([[undefined], [null], [{}], [{ mode: "CREATE" }], [{ mode: "evil" }]])("rejects unknown approval opts %j before any read (AUD-5-57)", async (opts) => {
    const r = await approveMembershipApplication(1, opts as never)
    expect(r).toEqual({ error: "Invalid approval mode" })
    expect(prisma.membershipApplication.findUnique).not.toHaveBeenCalled()
  })

  it.each([[0], [-1], [1.5], [3e9], [NaN]])("rejects merge with invalid familyId %p", async (familyId) => {
    const r = await approveMembershipApplication(1, { mode: "merge", familyId })
    expect(r).toEqual({ error: "Invalid family" })
    expect(prisma.membershipApplication.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a non-editor role", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "3", role: "VIEWER" } })
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ error: "Unauthorized" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("returns error when application missing", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await approveMembershipApplication(99, { mode: "create" })).toEqual({ error: "Application not found" })
  })

  it("is idempotent on an already-approved application", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp({ status: "APPROVED", linkedFamilyId: 5 }))
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ success: "Already approved", familyId: expect.any(Number) })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("refuses to approve a rejected application", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp({ status: "REJECTED" }))
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ error: "This application has already been reviewed." })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("aborts when the atomic claim loses a concurrent race", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    const tx = {
      family: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 5 }) },
      person: { createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      membershipApplication: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(tx))
    const r = await approveMembershipApplication(1, { mode: "create" })
    expect(r).toEqual({ error: "This application has already been reviewed." })
    expect(tx.family.create).not.toHaveBeenCalled()
  })
})

describe("rejectMembershipApplication", () => {
  beforeEach(() => {
    ;(prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(prisma))
  })

  it("rolls the rejection back when the in-transaction audit write fails", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    ;(prisma.membershipApplication.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    const r = await rejectMembershipApplication(1, "duplicate")
    expect(r).toEqual({ error: AUDIT_FAILED_ERROR })
  })

  it("sets REJECTED with the note via a guarded updateMany and audits in the same transaction", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    ;(prisma.membershipApplication.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const r = await rejectMembershipApplication(1, "duplicate")
    expect(r).toEqual({ success: "Application rejected" })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 9, "MEMBERSHIP_REJECTED", "MembershipApplication", 1, { hasNote: true })
    expect((prisma.membershipApplication.updateMany as jest.Mock).mock.calls[0][0]).toMatchObject({
      where: { id: 1, status: "PENDING" },
      data: { status: "REJECTED", reviewNote: "enc:duplicate", reviewedById: 9 },
    })
  })

  it("refuses to reject a non-pending application", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp({ status: "APPROVED", linkedFamilyId: 5 }))
    const r = await rejectMembershipApplication(1)
    expect(r).toEqual({ error: "This application has already been reviewed." })
    expect(prisma.membershipApplication.updateMany).not.toHaveBeenCalled()
  })

  it("writes no audit row when the guarded update matches 0 rows", async () => {
    ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue(makeApp())
    ;(prisma.membershipApplication.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await rejectMembershipApplication(1)).toEqual({ error: "This application has already been reviewed." })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("rejects a non-editor role", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "3", role: "VIEWER" } })
    expect(await rejectMembershipApplication(1)).toEqual({ error: "Unauthorized" })
  })
})
