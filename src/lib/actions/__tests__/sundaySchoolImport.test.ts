/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    sundaySchoolClass: { findMany: jest.fn() },
    family: { findMany: jest.fn() },
    person: { count: jest.fn() },
    sundaySchoolEnrolment: { findMany: jest.fn(), updateMany: jest.fn(), createMany: jest.fn() },
    sundaySchoolYearLock: { findUnique: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  }
  // A distinct client, so tests can tell work done on the tx from work done on prisma.
  // Its write delegates are separate too, so a write that escapes the tx hits `m` and fails the tests.
  const tx = { ...m, sundaySchoolEnrolment: { findMany: m.sundaySchoolEnrolment.findMany, updateMany: jest.fn(), createMany: jest.fn() } }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(tx))
  return { prisma: m, __tx: tx }
})
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import * as prismaMod from "@/lib/prisma"
import { planEnrolmentImport } from "@/lib/sundaySchoolImport"
import { commitEnrolmentImport, previewEnrolmentImport } from "@/lib/actions/sundaySchoolImport"

const txClient = (prismaMod as unknown as { __tx: typeof prisma }).__tx
const txEnrol = txClient.sundaySchoolEnrolment
const as = (role: UserRole) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const file = (csv: string) => {
  const fd = new FormData()
  fd.set("file", new File([csv], "e.csv", { type: "text/csv" }))
  return fd
}
const CSV = "family_name,first_name,last_name,class_name\nSmith,Ava,Smith,Kindy\nSmith,Ben,Smith,Kindy"
const LOCKED = "This school year is locked — it can no longer be changed"
let yearLocked = false

/** Row-lock replies: a live class, year lock per `yearLocked`, people echo their ids unless `people` given. */
function locks(people?: unknown[]) {
  ;(prisma.$queryRaw as jest.Mock).mockImplementation((sql: TemplateStringsArray, ...vals: unknown[]) => {
    const q = sql.join("?")
    if (q.includes('FROM "SundaySchoolYearLock"')) return Promise.resolve(yearLocked ? [{ year: 2026 }] : [])
    if (q.includes('FROM "SundaySchoolClass"')) return Promise.resolve([{ id: 5, year: 2026 }])
    if (Array.isArray(vals[0])) return Promise.resolve(people ?? (vals[0] as number[]).map((id) => ({ id })))
    return Promise.resolve([])
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  yearLocked = false
  as(UserRole.ADMIN)
  ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([{ id: 5, name: "Kindy", location: "" }])
  ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
    { id: 1, name: "Smith", people: [{ id: 10, firstName: "Ava", lastName: "Smith" }, { id: 11, firstName: "Ben", lastName: "Smith" }] },
  ])
  ;(prisma.person.count as jest.Mock).mockResolvedValue(2)
  ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.sundaySchoolEnrolment.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(prisma.sundaySchoolEnrolment.createMany as jest.Mock).mockResolvedValue({ count: 2 })
  ;(txEnrol.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(txEnrol.createMany as jest.Mock).mockResolvedValue({ count: 2 })
  ;(prisma.sundaySchoolYearLock.findUnique as jest.Mock).mockImplementation(() => Promise.resolve(yearLocked ? { year: 2026 } : null))
  locks()
})

describe("previewEnrolmentImport", () => {
  it.each([UserRole.VIEWER, UserRole.TEACHER, UserRole.AUDITOR])("%s is rejected", async (role) => {
    as(role)
    expect(await previewEnrolmentImport(2026, file(CSV))).toEqual({ error: "Unauthorized" })
    expect(prisma.family.findMany).not.toHaveBeenCalled()
  })
  it("rejects bad year, missing file and a locked year", async () => {
    expect(await previewEnrolmentImport(1999, file(CSV))).toEqual({ error: "Invalid school year" })
    expect(await previewEnrolmentImport(2026, new FormData())).toEqual({ error: "No file provided" })
    yearLocked = true
    expect(await previewEnrolmentImport(2026, file(CSV))).toEqual({ error: LOCKED })
  })
  it("previews unchanged, move and unmatched rows without writing", async () => {
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([{ personId: 10, classId: 5 }, { personId: 11, classId: 9 }])
    const r = await previewEnrolmentImport(2026, file(`${CSV}\nSmith,Zed,Smith,Kindy\nSmith,Ava,Smith,Nope`))
    if (!("preview" in r)) throw new Error("expected preview")
    expect(r.preview.rows.map((x) => x.status)).toEqual(["unchanged", "move", "error"])
    expect(r.preview.parseErrors).toHaveLength(1)
    expect(r.preview.errorCount).toBe(2)
    expect(prisma.sundaySchoolEnrolment.createMany).not.toHaveBeenCalled()
  })
  it("matches the family name case-insensitively with an insensitive DB lookup", async () => {
    const r = await previewEnrolmentImport(2026, file("family_name,first_name,last_name,class_name\nsMITH,ava,SMITH,kindy"))
    if (!("preview" in r)) throw new Error("expected preview")
    expect(r.preview.rows.map((x) => x.status)).toEqual(["enrol"])
    expect(prisma.family.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { archivedAt: null, OR: [{ name: { equals: "smith", mode: "insensitive" } }] },
    }))
  })
  it("limits HEADMASTER to child records in the person lookup", async () => {
    as(UserRole.HEADMASTER)
    await previewEnrolmentImport(2026, file(CSV))
    expect(prisma.family.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ people: expect.objectContaining({ where: { archivedAt: null, role: "CHILD" } }) }),
    }))
  })
  it("a blank location picks the blank-location class among same-name classes", async () => {
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([{ id: 5, name: "Kindy", location: "" }, { id: 6, name: "Kindy", location: "Main" }])
    const r = await previewEnrolmentImport(2026, file(CSV))
    if (!("preview" in r)) throw new Error("expected preview")
    expect(r.preview.rows.map((x) => x.status)).toEqual(["enrol", "enrol"])
    const plan = await planEnrolmentImport(prisma as never, 2026, CSV)
    expect(plan.rows.map((x) => x.classId)).toEqual([5, 5])
  })
  it("flags a class name shared across locations", async () => {
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([{ id: 5, name: "Kindy", location: "A" }, { id: 6, name: "Kindy", location: "B" }])
    const r = await previewEnrolmentImport(2026, file(CSV))
    if (!("preview" in r)) throw new Error("expected preview")
    expect(r.preview.rows[0].message).toMatch(/add a location/)
  })
})

describe("commitEnrolmentImport", () => {
  it("rejects a viewer with no transaction", async () => {
    as(UserRole.VIEWER)
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: "Unauthorized" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })
  it("enrols, audits inside the transaction and reports counts", async () => {
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ success: "Enrolled 2, moved 0, unchanged 0" })
    expect(txEnrol.createMany).toHaveBeenCalledWith({
      data: [{ classId: 5, personId: 10, year: 2026, enrolledAt: expect.any(Date) }, { classId: 5, personId: 11, year: 2026, enrolledAt: expect.any(Date) }],
      skipDuplicates: true,
    })
    expect(prisma.sundaySchoolEnrolment.createMany).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolEnrolment.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).toHaveBeenCalledWith(txClient, 1, "SS_ENROL_IMPORTED", "SundaySchoolClass", undefined,
      expect.objectContaining({ year: 2026, enrolled: 2, moved: 0 }))
  })
  it("takes per-person advisory and enrolment row locks, and rechecks child scope for HEADMASTER", async () => {
    as(UserRole.HEADMASTER)
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ success: "Enrolled 2, moved 0, unchanged 0" })
    const sqls = (prisma.$queryRaw as jest.Mock).mock.calls.map((c) => (c[0] as TemplateStringsArray).join("?"))
    expect(sqls.filter((q) => q.includes("pg_advisory_xact_lock(?::bigint)"))).toHaveLength(2)
    expect(sqls.some((q) => q.includes('FROM "SundaySchoolEnrolment"') && q.includes("FOR UPDATE"))).toBe(true)
    expect(prisma.person.count).toHaveBeenCalledWith({ where: { id: { in: [10, 11] }, archivedAt: null, role: "CHILD" } })
  })
  it("refuses a HEADMASTER import when a person is no longer a child at commit", async () => {
    as(UserRole.HEADMASTER)
    ;(prisma.person.count as jest.Mock).mockResolvedValue(1)
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: "A student was archived while importing — try again" })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
  })
  it("is idempotent: re-import of enrolled students writes nothing new", async () => {
    ;(prisma.sundaySchoolEnrolment.findMany as jest.Mock).mockResolvedValue([{ personId: 10, classId: 5 }, { personId: 11, classId: 5 }])
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ success: "Enrolled 0, moved 0, unchanged 2" })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
  })
  it("refuses everything when any row has an error", async () => {
    expect(await commitEnrolmentImport(2026, file(`${CSV}\nSmith,Zed,Smith,Kindy`)))
      .toEqual({ error: "Fix the rows with errors first, then upload the file again" })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses a locked year", async () => {
    yearLocked = true
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: LOCKED })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
  })
  it("refuses when a person was archived mid-import", async () => {
    locks([{ id: 10 }])
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: "A student was archived while importing — try again" })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("retries without writing when a rename changes the class a row resolves to after the locks", async () => {
    ;(prisma.sundaySchoolClass.findMany as jest.Mock)
      .mockResolvedValueOnce([{ id: 5, name: "Kindy", location: "" }])
      .mockResolvedValueOnce([{ id: 6, name: "Kindy", location: "Main" }])
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: "Someone else just changed these enrolments — try again" })
    expect(txEnrol.createMany).not.toHaveBeenCalled()
    expect(txEnrol.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("maps a unique-violation or write-conflict from the transaction to the retry message", async () => {
    const retry = "Someone else just changed these enrolments — try again"
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2002" })
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: retry })
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    expect(await commitEnrolmentImport(2026, file(CSV))).toEqual({ error: retry })
  })
  it("rethrows unexpected transaction errors", async () => {
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    await expect(commitEnrolmentImport(2026, file(CSV))).rejects.toThrow("db down")
  })
})
