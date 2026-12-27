/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    sundaySchoolClass: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), createManyAndReturn: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn(), deleteMany: jest.fn() },
    sundaySchoolTeacher: { create: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn() },
    sundaySchoolEnrolment: { findMany: jest.fn(), upsert: jest.fn(), updateMany: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    sundaySchoolYearLock: { upsert: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    auditLog: { findFirst: jest.fn() },
    sundaySchoolSession: { count: jest.fn() },
    sundaySchoolExam: { count: jest.fn() },
    sundaySchoolMessage: { count: jest.fn() },
    person: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  }
  m.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function" ? (arg as (tx: typeof m) => unknown)(m) : Promise.all(arg as unknown[]))
  return { prisma: m }
})
jest.mock("@/lib/rateLimit", () => jest.requireActual("@/test-utils/memoryRateLimit"))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("NEXT_REDIRECT") }) }))

import { auth } from "@/auth"
import { __resetRateLimit } from "@/test-utils/memoryRateLimit"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { redirect } from "next/navigation"
import { revalidatePath } from "next/cache"
import {
  addTeacher, enrolChildren, rolloverYear, createClass, updateClass, archiveClass, unenrolChild, removeTeacher, unlockSundaySchoolYear, lockSundaySchoolYear, searchEnrolCandidates,
  restoreClass, undoRollover,
} from "@/lib/actions/sundaySchool"
import { currentSchoolYear } from "@/lib/sundaySchool"

const as = (role: UserRole) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const liveClass = () => (prisma.sundaySchoolClass.findFirst as jest.Mock).mockResolvedValue({ id: 1, year: 2026 })
const form = (o: Record<string, string>) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(o)) fd.set(k, v)
  return fd
}

/** Row-lock replies, SQL-routed. Reset per test: a live class in an open year, live people. */
const raw: { cls: unknown[]; people?: unknown[]; person?: unknown[]; yearLocked: boolean } = { cls: [], yearLocked: false }
const LOCKED = "This school year is locked — it can no longer be changed"

beforeEach(() => {
  jest.clearAllMocks()
  __resetRateLimit()
  raw.cls = [{ id: 1, year: 2026 }]
  raw.people = undefined
  raw.person = undefined
  raw.yearLocked = false
  ;(prisma.$queryRaw as jest.Mock).mockImplementation((sql: TemplateStringsArray, ...vals: unknown[]) => {
    const q = sql.join("?")
    if (q.includes('FROM "SundaySchoolYearLock"')) return Promise.resolve(raw.yearLocked ? [{ year: 2026 }] : [])
    if (q.includes('FROM "SundaySchoolClass"')) return Promise.resolve(raw.cls)
    // Person locks: the batch lock echoes the ids it was given unless overridden.
    if (Array.isArray(vals[0])) return Promise.resolve(raw.people ?? (vals[0] as number[]).map((id) => ({ id })))
    return Promise.resolve(raw.person ?? [{ id: 1 }])
  })
})

describe("lockSundaySchoolYear", () => {
  it.each([UserRole.PASTOR, UserRole.OFFICE_ADMIN, UserRole.HEADMASTER, UserRole.TEACHER, UserRole.VIEWER, UserRole.AUDITOR, UserRole.EVENT_ORGANISER])(
    "%s is rejected with no write and no audit", async (role) => {
      as(role)
      expect(await lockSundaySchoolYear(2025)).toEqual({ error: "Unauthorized" })
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(prisma.sundaySchoolYearLock.createMany).not.toHaveBeenCalled()
      expect(logAuditTx).not.toHaveBeenCalled()
    })
  it("rejects an invalid year and the live demo", async () => {
    as(UserRole.ADMIN)
    expect(await lockSundaySchoolYear(1999)).toEqual({ error: "Invalid school year" })
    ;(assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Disabled in the live demo" })
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: "Disabled in the live demo" })
    expect(prisma.sundaySchoolYearLock.createMany).not.toHaveBeenCalled()
  })
  it("takes the rollover table lock before writing the lock row, then audits", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await lockSundaySchoolYear(2025)).toEqual({ success: "Locked 2025" })
    const sql = (prisma.$executeRaw as jest.Mock).mock.calls[0][0].join("?")
    expect(sql).toContain('LOCK TABLE "SundaySchoolClass", "SundaySchoolTeacher", "SundaySchoolEnrolment" IN SHARE ROW EXCLUSIVE MODE')
    expect(prisma.sundaySchoolYearLock.createMany).toHaveBeenCalledWith({ data: [{ year: 2025 }], skipDuplicates: true })
    expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ timeout: 60_000 })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_YEAR_LOCKED", "SundaySchoolClass", undefined, { year: 2025 })
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school")
  })
  it("refuses the current or a future year, which the page never offers", async () => {
    as(UserRole.ADMIN)
    const now = new Date().getFullYear() // Sydney year is this or next; both are refused
    expect(await lockSundaySchoolYear(now + 1)).toEqual({ error: "Only a past school year can be locked" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })
  it("refuses a year with no live classes, checked under the table lock", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValueOnce(0)
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: "No classes in 2025 to lock" })
    expect(prisma.sundaySchoolClass.count).toHaveBeenCalledWith({ where: { year: 2025, archivedAt: null } })
    expect((prisma.sundaySchoolClass.count as jest.Mock).mock.invocationCallOrder[0])
      .toBeGreaterThan((prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[0])
    expect(prisma.sundaySchoolYearLock.createMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("reports an already-locked year without auditing", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: "2025 is already locked" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("unlockSundaySchoolYear", () => {
  it.each([UserRole.PASTOR, UserRole.OFFICE_ADMIN, UserRole.VIEWER, UserRole.AUDITOR, UserRole.EVENT_ORGANISER])(
    "%s is rejected with no delete and no audit", async (role) => {
      as(role)
      expect(await unlockSundaySchoolYear(2026)).toEqual({ error: "Unauthorized" })
      expect(prisma.sundaySchoolYearLock.deleteMany).not.toHaveBeenCalled()
      expect(logAuditTx).not.toHaveBeenCalled()
    })
  it("rejects an invalid year", async () => {
    as(UserRole.ADMIN)
    expect(await unlockSundaySchoolYear(1999)).toEqual({ error: "Invalid school year" })
    expect(prisma.sundaySchoolYearLock.deleteMany).not.toHaveBeenCalled()
  })
  it("blocks in the live demo", async () => {
    ;(assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Disabled in the live demo" })
    expect(await unlockSundaySchoolYear(2026)).toEqual({ error: "Disabled in the live demo" })
    expect(prisma.sundaySchoolYearLock.deleteMany).not.toHaveBeenCalled()
  })
  it("deletes the lock row, audits and revalidates", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolYearLock.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await unlockSundaySchoolYear(2026)).toEqual({ success: "Unlocked 2026" })
    expect(prisma.sundaySchoolYearLock.deleteMany).toHaveBeenCalledWith({ where: { year: 2026 } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_YEAR_UNLOCKED", "SundaySchoolClass", undefined, { year: 2026 })
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school")
  })
  it("reports a year that is not locked, without auditing", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolYearLock.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await unlockSundaySchoolYear(2026)).toEqual({ error: "2026 is not locked" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("year lock (rolled-over year)", () => {
  beforeEach(() => { raw.yearLocked = true })
  it("refuses class edit and archive, writing nothing", async () => {
    as(UserRole.ADMIN); liveClass()
    expect(await updateClass(1, undefined, form({ name: "X", level: "1" }))).toEqual({ error: LOCKED })
    expect(await archiveClass(1)).toEqual({ error: LOCKED })
    expect(prisma.sundaySchoolClass.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses enrol, unenrol and teacher changes", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 7 })
    expect(await enrolChildren(1, [2])).toEqual({ error: LOCKED })
    expect(await unenrolChild(1, 2)).toEqual({ error: LOCKED })
    expect(await addTeacher(1, 7)).toEqual({ error: LOCKED })
    expect(await removeTeacher(1, 7)).toEqual({ error: LOCKED })
    expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolEnrolment.deleteMany).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolTeacher.create).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolTeacher.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("takes FOR UPDATE (not FOR SHARE) on the class row when updating the class itself", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await archiveClass(1)
    const classLock = (prisma.$queryRaw as jest.Mock).mock.calls
      .map((c) => (c[0] as TemplateStringsArray).join("?"))
      .find((q) => q.includes('FROM "SundaySchoolClass"') && q.includes("FOR "))
    expect(classLock).toContain("FOR UPDATE")
    expect(classLock).not.toContain("FOR SHARE")
  })
  it("refuses to roll over a source year locked while it waited", async () => {
    as(UserRole.ADMIN)
    raw.yearLocked = true
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    expect(await rolloverYear(2026)).toEqual({ error: LOCKED })
    expect(prisma.sundaySchoolClass.createManyAndReturn).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolYearLock.upsert).not.toHaveBeenCalled()
  })
  it("refuses a new class in a locked year", async () => {
    as(UserRole.ADMIN)
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: LOCKED })
    expect(prisma.sundaySchoolClass.create).not.toHaveBeenCalled()
  })
  it("takes the shared year lock before the class row lock, then checks the lock row, in the write's transaction", async () => {
    as(UserRole.ADMIN); liveClass()
    // A distinct tx client: every lock query must go through it, not the root client.
    const txRaw = jest.fn((sql: TemplateStringsArray, ...vals: unknown[]) =>
      (prisma.$queryRaw as jest.Mock).getMockImplementation()!(sql, ...vals))
    const tx = { ...prisma, $queryRaw: txRaw }
    ;(prisma.$transaction as jest.Mock).mockImplementationOnce((fn: (t: typeof tx) => unknown) => fn(tx))
    await unenrolChild(1, 2)
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    const calls = txRaw.mock.calls.map((c) => (c[0] as TemplateStringsArray).join("?"))
    // Year lock first (the closers' order), so undoRollover's delete cannot deadlock with a row-lock holder.
    expect(calls[0]).toContain('FROM "SundaySchoolClass"')
    expect(calls[0]).not.toContain("FOR ")
    expect(calls[1]).toContain("pg_advisory_xact_lock_shared(")
    expect(txRaw.mock.calls[1].slice(1)).toEqual([7177, 2026])
    expect(calls[2]).toContain('FROM "SundaySchoolClass"')
    expect(calls[2]).toContain("FOR SHARE")
    expect(calls[3]).toContain('FROM "SundaySchoolYearLock"')
  })
  it("closers take the exclusive year lock before their table lock", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 1 })
    await lockSundaySchoolYear(2025)
    const raw = prisma.$queryRaw as jest.Mock
    const i = raw.mock.calls.findIndex((c) => (c[0] as TemplateStringsArray).join("?").includes("pg_advisory_xact_lock("))
    expect(raw.mock.calls[i].slice(1)).toEqual([7177, 2025])
    expect(raw.mock.invocationCallOrder[i]).toBeLessThan((prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[0])
  })
})

describe("guards", () => {
  it.each([UserRole.VIEWER, UserRole.AUDITOR, UserRole.EVENT_ORGANISER, UserRole.TEACHER])("%s cannot mutate", async (role) => {
    as(role)
    expect(await archiveClass(1)).toEqual({ error: "Unauthorized" })
    expect(await enrolChildren(1, [2])).toEqual({ error: "Unauthorized" })
    expect(await rolloverYear(2026)).toEqual({ error: "Unauthorized" })
    expect(await createClass(2026, undefined, form({ name: "A", level: "1" }))).toEqual({ error: "Unauthorized" })
    expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolClass.create).not.toHaveBeenCalled()
  })
  it("blocks writes in the live demo before touching auth", async () => {
    ;(assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Disabled in the live demo" })
    expect(await unenrolChild(1, 2)).toEqual({ error: "Disabled in the live demo" })
    expect(auth).not.toHaveBeenCalled()
  })
  it("rejects an archived or missing class", async () => {
    as(UserRole.OFFICE_ADMIN)
    ;(prisma.sundaySchoolClass.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await enrolChildren(1, [2])).toEqual({ error: "Class not found" })
    expect((prisma.sundaySchoolClass.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ id: 1, archivedAt: null })
  })
  it("rejects a non-positive class id without a query", async () => {
    as(UserRole.ADMIN)
    expect(await removeTeacher(0, 2)).toEqual({ error: "Invalid class" })
    expect(prisma.sundaySchoolClass.findFirst).not.toHaveBeenCalled()
  })
})

describe("createClass", () => {
  it("lets a HEADMASTER create a class", async () => {
    as(UserRole.HEADMASTER)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockResolvedValue({ id: 5 })
    await expect(createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).rejects.toThrow("NEXT_REDIRECT")
    expect(prisma.sundaySchoolClass.create).toHaveBeenCalled()
    expect(redirect).toHaveBeenCalledWith("/sunday-school/5")
  })
  it("refuses a TEACHER", async () => {
    as(UserRole.TEACHER)
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: "Unauthorized" })
    expect(prisma.sundaySchoolClass.create).not.toHaveBeenCalled()
  })
  it("maps a duplicate to a friendly error", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockRejectedValue({ code: "P2002" })
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).toEqual({
      error: "A class with this name and location already exists for that year (it may be archived)",
    })
  })
  it("returns the validation message for a bad level", async () => {
    as(UserRole.ADMIN)
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "" }))).toEqual({ error: "Level must be a whole number" })
  })
  it("rejects a year out of range", async () => {
    as(UserRole.ADMIN)
    expect(await createClass(1999, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: "Invalid school year" })
  })
  it("creates with the bound year, audits and redirects to the new class", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockResolvedValue({ id: 5 })
    await expect(createClass(2026, undefined, form({ name: " Kindy ", level: "0", location: "Hall" }))).rejects.toThrow("NEXT_REDIRECT")
    expect(prisma.sundaySchoolClass.create).toHaveBeenCalledWith({
      data: { year: 2026, name: "Kindy", level: 0, location: "Hall", createdAt: expect.any(Date) }, select: { id: true },
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_CLASS_CREATED", "SundaySchoolClass", 5, expect.any(Object))
    expect(redirect).toHaveBeenCalledWith("/sunday-school/5")
  })
  it("takes the rollover table lock before inserting, so the two never interleave", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockResolvedValue({ id: 5 })
    await expect(createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).rejects.toThrow("NEXT_REDIRECT")
    expect((prisma.$executeRaw as jest.Mock).mock.calls[0][0].join("?")).toContain('LOCK TABLE "SundaySchoolClass" IN SHARE ROW EXCLUSIVE MODE')
    expect(prisma.sundaySchoolClass.create).toHaveBeenCalled()
  })
})

describe("updateClass / archiveClass", () => {
  it("updates name/level/location but never the year", async () => {
    as(UserRole.PASTOR)
    liveClass()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(updateClass(1, undefined, form({ name: "Years 1–2", level: "1", year: "2030" }))).rejects.toThrow("NEXT_REDIRECT")
    expect(prisma.sundaySchoolClass.updateMany).toHaveBeenCalledWith({
      where: { id: 1, archivedAt: null }, data: { name: "Years 1–2", level: 1, location: "" },
    })
  })
  it("refuses an update when the class was archived after the guard", async () => {
    as(UserRole.PASTOR)
    liveClass()
    raw.cls = []
    expect(await updateClass(1, undefined, form({ name: "Years 1–2", level: "1" }))).toEqual({ error: "Class not found" })
    expect(prisma.sundaySchoolClass.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("archives instead of deleting", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await archiveClass(1)).toBeUndefined()
    expect(prisma.sundaySchoolClass.updateMany).toHaveBeenCalledWith({
      where: { id: 1, archivedAt: null }, data: { archivedAt: expect.any(Date) },
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_CLASS_ARCHIVED", "SundaySchoolClass", 1, {})
  })
  it("does not audit an archive that changed no row", async () => {
    as(UserRole.ADMIN)
    liveClass()
    raw.cls = []
    expect(await archiveClass(1)).toEqual({ error: "Class not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("addTeacher", () => {
  it("requires the SUNDAY_SCHOOL_TEACHER tag", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await addTeacher(1, 5)).toEqual({ error: "Tag this person as a Sunday school teacher first" })
    expect((prisma.person.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({
      id: 5, archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" },
    })
    expect(prisma.sundaySchoolTeacher.create).not.toHaveBeenCalled()
  })
  it("treats a duplicate assignment as success", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 5 })
    ;(prisma.sundaySchoolTeacher.create as jest.Mock).mockRejectedValue({ code: "P2002" })
    expect(await addTeacher(1, 5)).toBeUndefined()
    // Nothing changed, so no audit row (AUD-5-35).
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("enrolChildren", () => {
  describe("headmaster enrol scope (AUD-5-01)", () => {
    const where = () => (prisma.person.findMany as jest.Mock).mock.calls[0][0].where
    it("HEADMASTER rejects an adult", async () => {
      as(UserRole.HEADMASTER)
      liveClass()
      ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
      expect(await enrolChildren(1, [7])).toEqual({ error: "Person not found" })
      expect(where().role).toBe("CHILD")
      expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
    })
    it("HEADMASTER accepts children", async () => {
      as(UserRole.HEADMASTER)
      liveClass()
      ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }, { id: 3 }])
      ;(prisma.person.count as jest.Mock).mockResolvedValue(2)
      ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
      expect(await enrolChildren(1, [2, 3])).toEqual({ success: "Enrolled 2" })
      expect(prisma.sundaySchoolEnrolment.upsert).toHaveBeenCalledTimes(2)
    })
    it("HEADMASTER is refused when the person stops being eligible before commit", async () => {
      as(UserRole.HEADMASTER)
      liveClass()
      ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 7 }])
      ;(prisma.person.count as jest.Mock).mockResolvedValue(0)
      expect(await enrolChildren(1, [7])).toEqual({ error: "Person not found" })
      expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
      expect(prisma.sundaySchoolEnrolment.updateMany).not.toHaveBeenCalled()
    })
    it("OFFICE_ADMIN still enrols anyone not archived", async () => {
      as(UserRole.OFFICE_ADMIN)
      liveClass()
      ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 7 }])
      ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
      await enrolChildren(1, [7])
      expect(where()).toEqual({ id: { in: [7] }, archivedAt: null })
      expect(prisma.person.count).not.toHaveBeenCalled()
    })
  })
  it("upserts by personId_year and reports moves", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }, { id: 3 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([
      { personId: 3, classId: 9, class: { archivedAt: null } },
      { personId: 2, classId: 8, class: { archivedAt: new Date() } },
    ])
    const r = await enrolChildren(1, [2, 3, 3])
    expect(prisma.sundaySchoolEnrolment.upsert).toHaveBeenCalledTimes(2)
    expect((prisma.sundaySchoolEnrolment.upsert as jest.Mock).mock.calls[1][0]).toEqual({
      where: { personId_year: { personId: 3, year: 2026 } },
      create: { classId: 1, personId: 3, year: 2026, enrolledAt: expect.any(Date) },
      update: { classId: 1 },
    })
    expect(r).toEqual({ success: "Enrolled 2 (1 moved from another class)" })
  })
  it("restarts enrolledAt only for children moving in from another class, before the upserts", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }, { id: 3 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    await enrolChildren(1, [2, 3])
    expect(prisma.sundaySchoolEnrolment.updateMany).toHaveBeenCalledWith({
      where: { personId: { in: [2, 3] }, year: 2026, classId: { not: 1 } },
      data: { classId: 1, enrolledAt: expect.any(Date) },
    })
    const moveOrder = (prisma.sundaySchoolEnrolment.updateMany as jest.Mock).mock.invocationCallOrder[0]
    expect(moveOrder).toBeLessThan((prisma.sundaySchoolEnrolment.upsert as jest.Mock).mock.invocationCallOrder[0])
  })
  it("locks the existing enrolment rows before reading them for the move count (#721)", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    // A distinct tx client: the lock must go through it (and the read too), not the root client.
    const txRaw = jest.fn((sql: TemplateStringsArray, ...vals: unknown[]) =>
      (prisma.$queryRaw as jest.Mock).getMockImplementation()!(sql, ...vals))
    const txFindMany = jest.fn().mockResolvedValue([])
    const tx = { ...prisma, $queryRaw: txRaw, sundaySchoolEnrolment: { ...prisma.sundaySchoolEnrolment, findMany: txFindMany } }
    ;(prisma.$transaction as jest.Mock).mockImplementationOnce((fn: (t: typeof tx) => unknown) => fn(tx))
    await enrolChildren(1, [2])
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    const idx = txRaw.mock.calls.findIndex(
      (c) => (c[0] as TemplateStringsArray).join("?").includes('FROM "SundaySchoolEnrolment"'),
    )
    expect(idx).toBeGreaterThanOrEqual(0)
    expect((txRaw.mock.calls[idx][0] as TemplateStringsArray).join("?")).toContain("FOR UPDATE")
    expect(txRaw.mock.invocationCallOrder[idx]).toBeLessThan(txFindMany.mock.invocationCallOrder[0])
    // Lock must also precede the writes, not just the read.
    const writeOrders = [prisma.sundaySchoolEnrolment.updateMany, prisma.sundaySchoolEnrolment.upsert]
      .flatMap((m) => (m as jest.Mock).mock.invocationCallOrder)
    expect(writeOrders.length).toBeGreaterThan(0)
    for (const w of writeOrders) expect(txRaw.mock.invocationCallOrder[idx]).toBeLessThan(w)
  })
  it("takes a per-person/year advisory lock (sorted) before reading, so first enrolments serialise (#960)", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 3 }, { id: 2 }])
    const txRaw = jest.fn((sql: TemplateStringsArray, ...vals: unknown[]) =>
      (prisma.$queryRaw as jest.Mock).getMockImplementation()!(sql, ...vals))
    const txFindMany = jest.fn().mockResolvedValue([])
    const tx = { ...prisma, $queryRaw: txRaw, sundaySchoolEnrolment: { ...prisma.sundaySchoolEnrolment, findMany: txFindMany } }
    ;(prisma.$transaction as jest.Mock).mockImplementationOnce((fn: (t: typeof tx) => unknown) => fn(tx))
    await enrolChildren(1, [3, 2])
    const locks = txRaw.mock.calls
      .map((c, i) => ({ sql: (c[0] as TemplateStringsArray).join("?"), val: c[1], i }))
      .filter((c) => c.sql.includes("pg_advisory_xact_lock(?::bigint)"))
    expect(locks).toHaveLength(2)
    expect(locks[0].val).toBe(String(2026 * 2147483648 + 2))
    expect(locks[1].val).toBe(String(2026 * 2147483648 + 3))
    expect(txRaw.mock.invocationCallOrder[locks[1].i]).toBeLessThan(txFindMany.mock.invocationCallOrder[0])
    // Lock must also precede the writes, not just the read.
    const writeOrders = [prisma.sundaySchoolEnrolment.updateMany, prisma.sundaySchoolEnrolment.upsert]
      .flatMap((m) => (m as jest.Mock).mock.invocationCallOrder)
    expect(writeOrders.length).toBeGreaterThan(0)
    for (const w of writeOrders) expect(txRaw.mock.invocationCallOrder[locks[1].i]).toBeLessThan(w)
  })
  it("refuses when the class is archived before the enrolment transaction", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    raw.cls = []
    expect(await enrolChildren(1, [2])).toEqual({ error: "Class not found" })
    expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses when a person is archived before the enrolment transaction", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }, { id: 3 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    raw.people = [{ id: 2 }]
    expect(await enrolChildren(1, [2, 3])).toEqual({ error: "Person not found" })
    expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("maps a concurrent enrol race to a retry message", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2002" })
    expect(await enrolChildren(1, [2])).toEqual({ error: "Someone else just changed these enrolments — try again" })
  })
  it("rejects an unknown or archived person", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    expect(await enrolChildren(1, [2, 3])).toEqual({ error: "Person not found" })
    expect(prisma.sundaySchoolEnrolment.upsert).not.toHaveBeenCalled()
  })
  it("rejects more than 200 ids", async () => {
    as(UserRole.ADMIN)
    liveClass()
    const ids = Array.from({ length: 201 }, (_, i) => i + 1)
    expect(await enrolChildren(1, ids)).toEqual({ error: "Too many people at once" })
  })
  it("rejects an empty selection and bad ids", async () => {
    as(UserRole.ADMIN)
    liveClass()
    expect(await enrolChildren(1, [])).toEqual({ error: "Pick at least one child" })
    expect(await enrolChildren(1, [-4])).toEqual({ error: "Invalid person" })
  })
})

describe("unenrolChild / removeTeacher success paths", () => {
  it("deletes the enrolment and audits", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolEnrolment.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    await unenrolChild(1, 5)
    expect(prisma.sundaySchoolEnrolment.deleteMany).toHaveBeenCalledWith({ where: { classId: 1, personId: 5 } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_UNENROLLED", "SundaySchoolClass", 1, { personId: 5 })
  })
  it("gives the live-class transaction room to queue behind a rollover", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolEnrolment.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    await unenrolChild(1, 5)
    expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ timeout: 90_000 })
  })
  it("refuses to add a teacher whose tag was removed mid-request", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 7 })
    raw.person = []
    expect(await addTeacher(1, 7)).toEqual({ error: "Tag this person as a Sunday school teacher first" })
    expect(prisma.sundaySchoolTeacher.create).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses to unenrol, add or remove a teacher once the class was archived mid-request", async () => {
    as(UserRole.ADMIN); liveClass()
    raw.cls = []
    expect(await unenrolChild(1, 5)).toEqual({ error: "Class not found" })
    expect(await removeTeacher(1, 7)).toEqual({ error: "Class not found" })
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 7 })
    expect(await addTeacher(1, 7)).toEqual({ error: "Class not found" })
    expect(prisma.sundaySchoolTeacher.create).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolEnrolment.deleteMany).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolTeacher.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("writes no audit row when the teacher link did not exist (AUD-5-35)", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolTeacher.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await removeTeacher(1, 7)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("deletes the teacher link and audits", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolTeacher.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    await removeTeacher(1, 7)
    expect(prisma.sundaySchoolTeacher.deleteMany).toHaveBeenCalledWith({ where: { classId: 1, personId: 7 } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_TEACHER_REMOVED", "SundaySchoolClass", 1, { personId: 7 })
  })
})

describe("audit in the same transaction (#3283)", () => {
  const failAudit = (n = 1) => { for (let i = 0; i < n; i++) (logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down")) }
  const rolloverFixtures = () => {
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "Kindy", level: 0, location: "", teachers: [], enrolments: [] },
    ])
    ;(prisma.sundaySchoolClass.createManyAndReturn as jest.Mock).mockResolvedValue([{ id: 101, name: "Kindy", location: "" }])
  }

  it("createClass returns the audit error and does not redirect", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockResolvedValue({ id: 5 })
    failAudit()
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(redirect).not.toHaveBeenCalled()
  })
  it("createClass maps a serialization conflict to a retry message", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.create as jest.Mock).mockResolvedValue({ id: 5 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await createClass(2026, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: "Another change was in progress. Please try again." })
  })
  it("updateClass and archiveClass return the audit error", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    failAudit(2)
    expect(await updateClass(1, undefined, form({ name: "Kindy", level: "0" }))).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await archiveClass(1)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("addTeacher returns the audit error", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 5 })
    ;(prisma.sundaySchoolTeacher.create as jest.Mock).mockResolvedValue({})
    failAudit()
    expect(await addTeacher(1, 5)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("addTeacher audits on the transaction after the insert", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 5 })
    ;(prisma.sundaySchoolTeacher.create as jest.Mock).mockResolvedValue({})
    expect(await addTeacher(1, 5)).toBeUndefined()
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_TEACHER_ADDED", "SundaySchoolClass", 1, { personId: 5 })
  })
  it("removeTeacher and unenrolChild return the audit error", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolTeacher.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.sundaySchoolEnrolment.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    failAudit(2)
    expect(await removeTeacher(1, 7)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await unenrolChild(1, 5)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("unenrolChild writes no audit row when no enrolment existed", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.sundaySchoolEnrolment.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await unenrolChild(1, 5)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
    // Still refreshes a stale tab that shows the child.
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school/1")
  })
  it("enrolChildren returns the audit error, or a retry message on P2034", async () => {
    as(UserRole.ADMIN); liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: 2 }])
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
    failAudit()
    expect(await enrolChildren(1, [2])).toEqual({ error: AUDIT_FAILED_ERROR })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await enrolChildren(1, [2])).toEqual({ error: "Someone else just changed these enrolments — try again" })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("rolloverYear returns the audit error or the busy message on P2034", async () => {
    as(UserRole.ADMIN)
    rolloverFixtures()
    failAudit()
    expect(await rolloverYear(2026)).toEqual({ error: AUDIT_FAILED_ERROR })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await rolloverYear(2026)).toEqual({ error: "2027 was changed by someone else during roll over — try again" })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("lockSundaySchoolYear and unlockSundaySchoolYear return the audit error", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(1)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.sundaySchoolYearLock.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    failAudit(2)
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await unlockSundaySchoolYear(2025)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("lock and unlock map a serialization conflict to a retry message", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(1)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.sundaySchoolYearLock.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValue({ code: "P2034" })
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: "2025 was changed by someone else — try again" })
    expect(await unlockSundaySchoolYear(2025)).toEqual({ error: "2025 was changed by someone else — try again" })
    ;(logAuditTx as jest.Mock).mockReset().mockResolvedValue(undefined)
  })
  it("lockSundaySchoolYear writes no audit row when the year was already locked", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(1)
    ;(prisma.sundaySchoolYearLock.createMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await lockSundaySchoolYear(2025)).toEqual({ error: "2025 is already locked" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("rolloverYear", () => {
  // Pin "now" (Date only) so the this-year-or-last-year source rule is deterministic (AUD-5-32).
  beforeAll(() => {
    jest.useFakeTimers({
      now: new Date("2026-10-11T00:00:00Z"),
      doNotFake: ["nextTick", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "performance", "hrtime"],
    })
  })
  afterAll(() => jest.useRealTimers())
  it("AUD-5-32: refuses a source year older than last year or in the future, before any write", async () => {
    as(UserRole.ADMIN)
    const msg = "Roll over is only available from this school year or last year"
    expect(await rolloverYear(2024)).toEqual({ error: msg })
    expect(await rolloverYear(2027)).toEqual({ error: msg })
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolClass.count).not.toHaveBeenCalled()
  })
  it("refuses when next year already has classes", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(2)
    expect(await rolloverYear(2026)).toEqual({ error: "2027 already has classes — roll over is one-time" })
    expect(prisma.sundaySchoolClass.create).not.toHaveBeenCalled()
  })
  it("refuses to roll over into a locked year, holding both year locks in ascending order", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    const raw = prisma.$queryRaw as jest.Mock
    raw.mockImplementation((q: TemplateStringsArray, ...args: unknown[]) =>
      Promise.resolve(q.join("?").includes('FROM "SundaySchoolYearLock"') && args[0] === 2027 ? [{ year: 2027 }] : []))
    expect(await rolloverYear(2026)).toEqual({ error: "2027 is locked — unlock it before rolling over into it" })
    const holds = raw.mock.calls.filter((c) => (c[0] as TemplateStringsArray).join("?").includes("pg_advisory_xact_lock("))
    expect(holds.map((c) => c[2])).toEqual([2026, 2027])
    expect(prisma.sundaySchoolClass.createManyAndReturn).not.toHaveBeenCalled()
  })
  it("refuses when there is nothing to roll over", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
    expect(await rolloverYear(2026)).toEqual({ error: "No classes in 2026 to roll over" })
  })
  it("creates copies, teachers and promoted enrolments in one transaction", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "Kindy", level: 0, location: "", teachers: [{ personId: 7 }], enrolments: [{ personId: 10 }] },
      { id: 2, name: "Years 1–2", level: 1, location: "", teachers: [], enrolments: [{ personId: 20 }] },
    ])
    // Returned out of order on purpose: ids are matched by (name, location).
    ;(prisma.sundaySchoolClass.createManyAndReturn as jest.Mock).mockResolvedValue([
      { id: 102, name: "Years 1–2", location: "" }, { id: 101, name: "Kindy", location: "" },
    ])
    ;(prisma.sundaySchoolEnrolment.createMany as jest.Mock).mockResolvedValue({ count: 1 })
    const r = await rolloverYear(2026)
    // Locks the three tables first, then reads at READ COMMITTED.
    expect((prisma.$executeRaw as jest.Mock).mock.calls[0][0].join("?")).toContain('IN SHARE ROW EXCLUSIVE MODE')
    expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual({ isolationLevel: "ReadCommitted", timeout: 60_000 })
    expect((prisma.sundaySchoolClass.findMany as jest.Mock).mock.calls[0][0].select.teachers.where).toEqual({
      person: { archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" } },
    })
    expect(prisma.sundaySchoolClass.createManyAndReturn).toHaveBeenCalledWith({
      data: [
        { year: 2027, name: "Kindy", level: 0, location: "" },
        { year: 2027, name: "Years 1–2", level: 1, location: "" },
      ],
      select: { id: true, name: true, location: true },
    })
    expect(prisma.sundaySchoolTeacher.createMany).toHaveBeenCalledWith({ data: [{ classId: 101, personId: 7 }], skipDuplicates: true })
    expect(prisma.sundaySchoolEnrolment.createMany).toHaveBeenCalledWith({
      data: [{ classId: 102, personId: 10, year: 2027 }], skipDuplicates: true,
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ROLLOVER", "SundaySchoolClass", 101, {
      fromYear: 2026, classes: 2, placed: 1, unplaced: 1,
    })
    expect(r).toEqual({ success: "Created 2 classes for 2027; moved 1 child; 1 need placing by hand" })
    // Source year is locked in the same transaction as the copy.
    expect(prisma.sundaySchoolYearLock.upsert).toHaveBeenCalledWith({ where: { year: 2026 }, create: { year: 2026 }, update: {} })
  })
  it("does not lock the year when the rollover fails", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
    await rolloverYear(2026)
    expect(prisma.sundaySchoolYearLock.upsert).not.toHaveBeenCalled()
  })
  it("counts only enrolments actually written", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "C1", level: 0, location: "", teachers: [], enrolments: [{ personId: 10 }, { personId: 11 }] },
      { id: 2, name: "C2", level: 1, location: "", teachers: [], enrolments: [] },
    ])
    ;(prisma.sundaySchoolClass.createManyAndReturn as jest.Mock).mockResolvedValue([
      { id: 101, name: "C1", location: "" }, { id: 102, name: "C2", location: "" },
    ])
    ;(prisma.sundaySchoolEnrolment.createMany as jest.Mock).mockResolvedValue({ count: 1 }) // one already placed
    expect(await rolloverYear(2026)).toEqual({ success: "Created 2 classes for 2027; moved 1 child; 1 need placing by hand" })
  })
  it("counts any class in next year, archived included", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(1)
    await rolloverYear(2026)
    expect(prisma.sundaySchoolClass.count).toHaveBeenCalledWith({ where: { year: 2027 } })
  })
  it("maps a serialization failure to a retry message", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "Kindy", level: 0, location: "", teachers: [], enrolments: [] },
    ])
    ;(prisma.sundaySchoolClass.createManyAndReturn as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await rolloverYear(2026)).toEqual({ error: "2027 was changed by someone else during roll over — try again" })
  })
  it("maps a unique violation (archived or concurrent copy) to a clear error", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "Kindy", level: 0, location: "", teachers: [], enrolments: [] },
    ])
    ;(prisma.sundaySchoolClass.createManyAndReturn as jest.Mock).mockRejectedValueOnce({ code: "P2002" })
    expect(await rolloverYear(2026)).toEqual({
      error: "2027 already has a class with the same name and location (it may be archived) — rename or remove it first",
    })
  })
})

describe("restoreClass", () => {
  const archivedRow = () => (prisma.sundaySchoolClass.findFirst as jest.Mock).mockResolvedValue({ year: 2026 })
  it.each([UserRole.VIEWER, UserRole.AUDITOR, UserRole.TEACHER, UserRole.EVENT_ORGANISER])("%s is rejected", async (role) => {
    as(role)
    expect(await restoreClass(1)).toEqual({ error: "Unauthorized" })
    expect(prisma.sundaySchoolClass.updateMany).not.toHaveBeenCalled()
  })
  it("rejects an invalid id and a class that is not archived", async () => {
    as(UserRole.ADMIN)
    expect(await restoreClass(0)).toEqual({ error: "Invalid ID" })
    ;(prisma.sundaySchoolClass.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await restoreClass(1)).toEqual({ error: "Class not found" })
    expect(prisma.sundaySchoolClass.updateMany).not.toHaveBeenCalled()
  })
  it("clears archivedAt and audits", async () => {
    as(UserRole.HEADMASTER)
    archivedRow()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await restoreClass(1)).toBeUndefined()
    expect(prisma.sundaySchoolClass.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, archivedAt: { not: null } } }))
    expect(prisma.sundaySchoolClass.updateMany).toHaveBeenCalledWith({ where: { id: 1, archivedAt: { not: null } }, data: { archivedAt: null } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_CLASS_RESTORED", "SundaySchoolClass", 1, {})
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school")
  })
  it("refuses a locked year without writing", async () => {
    as(UserRole.ADMIN)
    archivedRow()
    raw.yearLocked = true
    expect(await restoreClass(1)).toEqual({ error: LOCKED })
    expect(prisma.sundaySchoolClass.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("reports a class restored by someone else without auditing", async () => {
    as(UserRole.ADMIN)
    archivedRow()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await restoreClass(1)).toEqual({ error: "Class not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("returns the audit error when the audit write fails", async () => {
    as(UserRole.ADMIN)
    archivedRow()
    ;(prisma.sundaySchoolClass.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await restoreClass(1)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe("undoRollover", () => {
  const from = currentSchoolYear()
  const to = from + 1
  /** Year-lock replies: only `lockedYears` are locked. */
  const lockedOnly = (...lockedYears: number[]) =>
    (prisma.$queryRaw as jest.Mock).mockImplementation((sql: TemplateStringsArray, ...vals: unknown[]) =>
      Promise.resolve(sql.join("?").includes('FROM "SundaySchoolYearLock"') && lockedYears.includes(vals[0] as number) ? [{ year: vals[0] }] : []))
  const setup = (counts: { classes?: number; sessions?: number; exams?: number; messages?: number } = {}) => {
    as(UserRole.ADMIN)
    lockedOnly(from)
    // Classes added after the rollover (createdAt filter) default to none.
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockImplementation(({ where }: { where: { createdAt?: unknown } }) =>
      Promise.resolve(where.createdAt ? 0 : (counts.classes ?? 3)))
    ;(prisma.sundaySchoolSession.count as jest.Mock).mockResolvedValue(counts.sessions ?? 0)
    ;(prisma.sundaySchoolExam.count as jest.Mock).mockResolvedValue(counts.exams ?? 0)
    ;(prisma.sundaySchoolMessage.count as jest.Mock).mockResolvedValue(counts.messages ?? 0)
    classDelete().mockResolvedValue({ count: 3 })
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue({ createdAt: new Date("2026-01-01") })
  }
  const classDelete = () => prisma.sundaySchoolClass.deleteMany as jest.Mock
  it.each([UserRole.PASTOR, UserRole.OFFICE_ADMIN, UserRole.HEADMASTER, UserRole.VIEWER, UserRole.AUDITOR])("%s is rejected", async (role) => {
    as(role)
    expect(await undoRollover(from)).toEqual({ error: "Unauthorized" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })
  it("rejects an invalid or too-old source year", async () => {
    as(UserRole.ADMIN)
    expect(await undoRollover(1999)).toEqual({ error: "Invalid school year" })
    expect(await undoRollover(from - 5)).toMatchObject({ error: expect.any(String) })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })
  it("deletes the new year's classes, re-opens the source year and audits, under the rollover locks", async () => {
    setup()
    expect(await undoRollover(from)).toEqual({ success: `Removed 3 classes from ${to} and re-opened ${from}` })
    expect((prisma.$executeRaw as jest.Mock).mock.calls[0][0].join("?")).toContain("SHARE ROW EXCLUSIVE MODE")
    expect(classDelete()).toHaveBeenCalledWith({ where: { year: to } })
    expect(prisma.sundaySchoolYearLock.deleteMany).toHaveBeenCalledWith({ where: { year: from } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ROLLOVER_UNDONE", "SundaySchoolClass", undefined, { fromYear: from, classesRemoved: 3 })
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school")
  })
  it.each([["sessions"], ["exams"], ["messages"]])("is refused once the new year has %s", async (kind) => {
    setup({ [kind]: 1 })
    expect(await undoRollover(from)).toEqual({ error: `${to} already has rolls, exams or messages — it can no longer be undone` })
    expect(classDelete()).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolYearLock.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("is refused when no rollover is on record for the year", async () => {
    setup()
    ;(prisma.auditLog.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await undoRollover(from)).toEqual({ error: `${to} was not created by a roll over from ${from}, so it can't be undone` })
    expect(prisma.auditLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: "SS_ROLLOVER", resourceType: "SundaySchoolClass", metadata: { path: ["fromYear"], equals: from } },
    }))
    expect(classDelete()).not.toHaveBeenCalled()
  })
  it("is refused when classes or enrolments were added to the new year after the rollover", async () => {
    setup()
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockImplementation(({ where }: { where: { createdAt?: unknown } }) =>
      Promise.resolve(where.createdAt ? 1 : 3))
    expect(await undoRollover(from)).toEqual({ error: `${to} has been changed since the roll over — it can no longer be undone` })
    expect(classDelete()).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("is refused when only an enrolment was added after the rollover", async () => {
    setup()
    ;(prisma.sundaySchoolEnrolment.count as jest.Mock).mockResolvedValue(1)
    expect(await undoRollover(from)).toEqual({ error: `${to} has been changed since the roll over — it can no longer be undone` })
    expect(classDelete()).not.toHaveBeenCalled()
  })
  it("is refused when the source year was not locked, or the new year is locked or empty", async () => {
    setup()
    lockedOnly()
    expect(await undoRollover(from)).toEqual({ error: `${from} is not locked, so there is no roll over to undo` })
    lockedOnly(from, to)
    expect(await undoRollover(from)).toEqual({ error: `${to} is locked — unlock it first` })
    setup({ classes: 0 })
    expect(await undoRollover(from)).toEqual({ error: `${to} has no classes to remove` })
    expect(classDelete()).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("searchEnrolCandidates", () => {
  const row = { id: 2, firstName: "Amy", lastName: "Brown", role: "CHILD", family: { name: "Brown" }, sundaySchoolEnrolments: [{ class: { name: "Years 3–4" } }] }

  it.each([UserRole.VIEWER, UserRole.AUDITOR, UserRole.TEACHER])("%s is rejected with no query", async (role) => {
    as(role)
    expect(await searchEnrolCandidates(1, "amy", true)).toEqual({ error: "Unauthorized" })
    expect(prisma.person.findMany).not.toHaveBeenCalled()
  })

  it("returns nothing for a short query without touching the DB", async () => {
    as(UserRole.ADMIN)
    liveClass()
    expect(await searchEnrolCandidates(1, " a ", true)).toEqual({ people: [] })
    expect(prisma.person.findMany).not.toHaveBeenCalled()
  })

  it("rejects an unknown or archived class", async () => {
    as(UserRole.ADMIN)
    ;(prisma.sundaySchoolClass.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await searchEnrolCandidates(1, "amy", true)).toEqual({ error: "Class not found" })
  })

  it("searches names and family, excludes the class's own roll, and maps names only", async () => {
    as(UserRole.OFFICE_ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([row])
    expect(await searchEnrolCandidates(1, "amy brown", true)).toEqual({
      people: [{ id: 2, name: "Amy Brown", familyName: "Brown", isChild: true, currentClass: "Years 3–4" }],
    })
    const args = (prisma.person.findMany as jest.Mock).mock.calls[0][0]
    expect(args.where).toMatchObject({ archivedAt: null, role: "CHILD", sundaySchoolEnrolments: { none: { classId: 1 } } })
    expect(args.where.AND).toHaveLength(2)
    expect(args.where.AND[0].OR).toHaveLength(3)
    expect(args.take).toBe(30)
    expect(Object.keys(args.select)).not.toContain("email")
    expect(Object.keys(args.select)).not.toContain("mobile")
  })

  it("drops the role filter when Children only is off (staff)", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await searchEnrolCandidates(1, "amy", false)
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where).not.toHaveProperty("role")
  })

  it("keeps a HEADMASTER to children even when Children only is off", async () => {
    as(UserRole.HEADMASTER)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await searchEnrolCandidates(1, "amy", false)
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where.role).toBe("CHILD")
  })

  it("uses at most three words of the query", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await searchEnrolCandidates(1, "a1 b2 c3 d4 e5", true)
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where.AND).toHaveLength(3)
  })

  it("ignores one-letter words and returns nothing when none are left", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    expect(await searchEnrolCandidates(1, "a e", true)).toEqual({ people: [] })
    expect(prisma.person.findMany).not.toHaveBeenCalled()
    await searchEnrolCandidates(1, "a amy", true)
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where.AND).toHaveLength(1)
  })

  it("escapes % and _ so they match literally, not as ILIKE wildcards", async () => {
    as(UserRole.ADMIN)
    liveClass()
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    await searchEnrolCandidates(1, "a_b 50%", true)
    const ands = (prisma.person.findMany as jest.Mock).mock.calls[0][0].where.AND
    expect(ands[0].OR[0]).toEqual({ firstName: { contains: "a\\_b", mode: "insensitive" } })
    expect(ands[1].OR[1]).toEqual({ lastName: { contains: "50\\%", mode: "insensitive" } })
  })

  it("rate limits per actor: 60 searches pass, the 61st fails, another actor is unaffected", async () => {
    const limited = { error: "Too many searches. Wait a minute and try again." }
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "9001", role: UserRole.ADMIN } })
    liveClass()
    for (let i = 0; i < 60; i++) expect(await searchEnrolCandidates(1, "amy", true)).not.toEqual(limited)
    expect(await searchEnrolCandidates(1, "amy", true)).toEqual(limited)
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "9002", role: UserRole.ADMIN } })
    expect(await searchEnrolCandidates(1, "amy", true)).not.toEqual(limited)
  })
})
