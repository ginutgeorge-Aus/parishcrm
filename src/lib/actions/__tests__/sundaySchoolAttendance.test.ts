/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    sundaySchoolClass: { findFirst: jest.fn() },
    sundaySchoolSession: { findUnique: jest.fn(), createMany: jest.fn(), findUniqueOrThrow: jest.fn() },
    sundaySchoolEnrolment: { findFirst: jest.fn() },
    sundaySchoolAttendance: { findFirst: jest.fn(), findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn(), updateMany: jest.fn() },
    sundaySchoolRollMarker: { createMany: jest.fn(), deleteMany: jest.fn() },
    user: { findFirst: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
  return { prisma: m }
})
jest.mock("@/lib/sundaySchoolAccess", () => ({ canMarkRoll: jest.fn() }))
jest.mock("@/lib/dates", () => ({ sydneyTodayYMD: () => "2026-10-11" }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
import { assertNotDemo } from "@/lib/demoMode"
import { revalidatePath } from "next/cache"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { signBadge } from "@/lib/sundaySchoolBadge"
import { setAttendance, markUnmarkedPresent, addRollMarker, removeRollMarker, scanBadge } from "@/lib/actions/sundaySchoolAttendance"

const as = (role: UserRole) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const p = prisma as unknown as {
  sundaySchoolClass: { findFirst: jest.Mock }
  sundaySchoolSession: { findUnique: jest.Mock; createMany: jest.Mock; findUniqueOrThrow: jest.Mock }
  sundaySchoolEnrolment: { findFirst: jest.Mock }
  sundaySchoolAttendance: { findFirst: jest.Mock; findUnique: jest.Mock; upsert: jest.Mock; deleteMany: jest.Mock; createMany: jest.Mock; updateMany: jest.Mock }
  sundaySchoolRollMarker: { createMany: jest.Mock; deleteMany: jest.Mock }
  user: { findFirst: jest.Mock }
  $queryRaw: jest.Mock
}
/** Lock queries: class row; `enrolled` = person ids the enrolment lock returns; Person row live or archived. */
const locks = (enrolled: number[], classLive = true, personLive = true, yearLocked = false) =>
  p.$queryRaw.mockImplementation((sql: TemplateStringsArray) => {
    const q = sql.join("?")
    if (q.includes('FROM "SundaySchoolYearLock"')) return Promise.resolve(yearLocked ? [{ year: 2026 }] : [])
    if (q.includes('FROM "SundaySchoolClass"')) return Promise.resolve(classLive ? [{ id: 4, year: 2026 }] : [])
    if (q.includes('FROM "Person"')) return Promise.resolve(personLive ? [{ id: 3 }] : [])
    return Promise.resolve(enrolled.map((personId) => ({ personId })))
  })

beforeEach(() => {
  jest.clearAllMocks()
  as(UserRole.ADMIN)
  ;(canMarkRoll as jest.Mock).mockResolvedValue(true)
  p.sundaySchoolClass.findFirst.mockResolvedValue({ year: 2026, id: 4 })
  p.sundaySchoolSession.findUnique.mockResolvedValue(null)
  p.sundaySchoolSession.findUniqueOrThrow.mockResolvedValue({ id: 55 })
  locks([3])
})

describe("year lock", () => {
  const LOCKED = "This school year is locked — it can no longer be changed"
  it("refuses every roll write for a rolled-over year, inside the transaction", async () => {
    locks([3], true, true, true)
    p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: LOCKED })
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ error: LOCKED })
    expect(await addRollMarker(4, 9)).toEqual({ error: LOCKED })
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolRollMarker.createMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("roll guards", () => {
  it("refuses when canMarkRoll is false, without writes", async () => {
    as(UserRole.EVENT_ORGANISER)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Unauthorized" })
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ error: "Unauthorized" })
    expect(canMarkRoll).toHaveBeenCalledWith(1, 4, UserRole.EVENT_ORGANISER)
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
  })
  it("lets a TEACHER mark an assigned class, not another", async () => {
    as(UserRole.TEACHER)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toBeUndefined()
    expect(canMarkRoll).toHaveBeenCalledWith(1, 4, UserRole.TEACHER)
    expect(p.sundaySchoolAttendance.upsert).toHaveBeenCalledTimes(1)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await setAttendance(5, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Unauthorized" })
    expect(p.sundaySchoolAttendance.upsert).toHaveBeenCalledTimes(1)
  })
  it("lets a HEADMASTER mark", async () => {
    as(UserRole.HEADMASTER)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toBeUndefined()
    expect(p.sundaySchoolAttendance.upsert).toHaveBeenCalledTimes(1)
  })
  it("refuses a signed-out user", async () => {
    ;(auth as jest.Mock).mockResolvedValue(null)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Unauthorized" })
    expect(canMarkRoll).not.toHaveBeenCalled()
  })
  it("blocks the live demo before auth", async () => {
    ;(assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Disabled in the live demo" })
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Disabled in the live demo" })
    expect(auth).not.toHaveBeenCalled()
  })
  it("rejects an archived or missing class", async () => {
    p.sundaySchoolClass.findFirst.mockResolvedValue(null)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Class not found" })
    expect(p.sundaySchoolClass.findFirst.mock.calls[0][0].where).toEqual({ id: 4, archivedAt: null })
  })
  it("rejects a class archived after the guard (lock finds no live row)", async () => {
    locks([3], false)
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Class not found" })
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
  })
  it.each([
    ["2026-10-12", "Can't take a roll for a future date"],
    ["2025-12-28", "This class is for 2026"],
    ["2026-13-01", "Invalid date"],
    ["", "Invalid date"],
  ])("date %s → %s", async (ymd, error) => {
    expect(await setAttendance(4, ymd, 3, "PRESENT")).toEqual({ error })
    expect(await markUnmarkedPresent(4, ymd)).toEqual({ error })
  })
  it("rejects an unknown status and bad ids", async () => {
    expect(await setAttendance(4, "2026-10-11", 3, "HERE" as never)).toEqual({ error: "Invalid status" })
    expect(await setAttendance(4, "2026-10-11", 0, "PRESENT")).toEqual({ error: "Invalid person" })
    expect(await setAttendance(-1, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Invalid class" })
  })
})

describe("setAttendance", () => {
  it("refuses a child not enrolled and never marked", async () => {
    locks([])
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Child is not in this class" })
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
  })
  it("allows correcting a prior mark for a child since moved out", async () => {
    locks([])
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ id: 9 })
    expect(await setAttendance(4, "2026-10-04", 3, "ABSENT")).toBeUndefined()
    expect(p.sundaySchoolAttendance.findUnique).toHaveBeenCalledWith({
      where: { sessionId_personId: { sessionId: 55, personId: 3 } }, select: { id: true },
    })
    expect(p.sundaySchoolAttendance.upsert).toHaveBeenCalled()
  })
  it("refuses correcting a prior mark once the Person is archived", async () => {
    locks([], true, false)
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ id: 9 })
    expect(await setAttendance(4, "2026-10-04", 3, "ABSENT")).toEqual({ error: "Child is not in this class" })
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
  })
  it("won't clear the only mark of a child who has left the class", async () => {
    locks([])
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ id: 9 })
    expect(await setAttendance(4, "2026-10-04", 3, null)).toEqual({
      error: "This child has left the class, so their mark can be changed but not cleared",
    })
    expect(p.sundaySchoolAttendance.deleteMany).not.toHaveBeenCalled()
  })
  it("creates the session lazily and upserts the mark", async () => {
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toBeUndefined()
    const date = new Date("2026-10-11T00:00:00.000Z")
    expect(p.sundaySchoolSession.createMany).toHaveBeenCalledWith({ data: [{ classId: 4, date }], skipDuplicates: true })
    expect(p.sundaySchoolSession.findUniqueOrThrow).toHaveBeenCalledWith({ where: { classId_date: { classId: 4, date } }, select: { id: true } })
    expect(p.sundaySchoolAttendance.upsert).toHaveBeenCalledWith({
      where: { sessionId_personId: { sessionId: 55, personId: 3 } },
      create: { sessionId: 55, personId: 3, status: "PRESENT", markedById: 1 },
      update: { status: "PRESENT", markedById: 1 },
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ATTENDANCE_MARKED", "SundaySchoolClass", 4, { date: "2026-10-11", personId: 3, status: "PRESENT", previousStatus: null })
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school/4/roll")
    expect(revalidatePath).toHaveBeenCalledWith("/my-classes/4/roll")
  })
  it("reuses an existing session", async () => {
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 77 })
    await setAttendance(4, "2026-10-11", 3, "LATE")
    expect(p.sundaySchoolSession.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.upsert.mock.calls[0][0].where).toEqual({ sessionId_personId: { sessionId: 77, personId: 3 } })
  })
  it("clearing with no session is a no-op success", async () => {
    expect(await setAttendance(4, "2026-10-11", 3, null)).toBeUndefined()
    expect(p.sundaySchoolSession.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.deleteMany).not.toHaveBeenCalled()
  })
  it("AUD-5-31: audits the previous status when a mark is overwritten", async () => {
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ status: "ABSENT" })
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toBeUndefined()
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ATTENDANCE_MARKED", "SundaySchoolClass", 4, { date: "2026-10-11", personId: 3, status: "PRESENT", previousStatus: "ABSENT" })
  })
  it("clearing deletes the mark", async () => {
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ status: "LATE" })
    p.sundaySchoolAttendance.deleteMany.mockResolvedValue({ count: 1 })
    expect(await setAttendance(4, "2026-10-11", 3, null)).toBeUndefined()
    expect(p.sundaySchoolAttendance.deleteMany).toHaveBeenCalledWith({ where: { sessionId: 55, personId: 3 } })
    expect(p.sundaySchoolAttendance.upsert).not.toHaveBeenCalled()
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ATTENDANCE_MARKED", "SundaySchoolClass", 4, { date: "2026-10-11", personId: 3, status: null, previousStatus: "LATE" })
  })
  it("clearing a mark that is already gone writes no audit row", async () => {
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    p.sundaySchoolAttendance.deleteMany.mockResolvedValue({ count: 0 })
    expect(await setAttendance(4, "2026-10-11", 3, null)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("returns the audit error (mark rolled back) when the in-transaction audit write fails", async () => {
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("maps a serialization conflict to a retry message", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce({ code: "P2034" })
    p.sundaySchoolSession.findUnique.mockResolvedValue({ id: 55 })
    expect(await setAttendance(4, "2026-10-11", 3, "PRESENT")).toEqual({ error: "Another change was in progress. Please try again." })
  })
})

describe("markUnmarkedPresent", () => {
  it("creates marks for enrolled children only, skipping existing", async () => {
    locks([3, 5])
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 2 })
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ success: "Marked 2 present" })
    expect(p.sundaySchoolAttendance.createMany).toHaveBeenCalledWith({
      data: [
        { sessionId: 55, personId: 3, status: "PRESENT", markedById: 1 },
        { sessionId: 55, personId: 5, status: "PRESENT", markedById: 1 },
      ],
      skipDuplicates: true,
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ATTENDANCE_BULK_PRESENT", "SundaySchoolClass", 4, { date: "2026-10-11", count: 2 })
  })
  it("AUD-5-29: only picks children enrolled on or before the roll date", async () => {
    locks([3])
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 1 })
    await markUnmarkedPresent(4, "2026-10-04")
    const enrolSql = p.$queryRaw.mock.calls.find(([sql, ...vals]) => sql.join("?").includes('FROM "SundaySchoolEnrolment"') && vals.includes("2026-10-04"))
    expect(enrolSql).toBeDefined()
    // UTC-stored timestamp read as UTC, then shifted to the church zone (bound, from APP_TIMEZONE).
    expect(enrolSql![0].join("?")).toContain('"enrolledAt" AT TIME ZONE \'UTC\' AT TIME ZONE ?)::date <=')
    expect(enrolSql!.slice(1)).toContain("Australia/Sydney")
  })
  it("an empty class creates no session", async () => {
    locks([])
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ success: "Marked 0 present" })
    expect(p.sundaySchoolSession.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("writes no audit row when every enrolled child is already marked", async () => {
    locks([3])
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 0 })
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ success: "Marked 0 present" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("returns the audit error when the in-transaction audit write fails", async () => {
    locks([3])
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await markUnmarkedPresent(4, "2026-10-11")).toEqual({ error: AUDIT_FAILED_ERROR })
  })
})

describe("roll markers", () => {
  it.each([UserRole.EVENT_ORGANISER, UserRole.TEACHER, UserRole.VIEWER, UserRole.AUDITOR])("%s cannot assign", async (role) => {
    as(role)
    expect(await addRollMarker(4, 9)).toEqual({ error: "Unauthorized" })
    expect(await removeRollMarker(4, 9)).toEqual({ error: "Unauthorized" })
    expect(p.sundaySchoolRollMarker.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolRollMarker.deleteMany).not.toHaveBeenCalled()
  })
  it("refuses a non-organiser or archived target", async () => {
    as(UserRole.OFFICE_ADMIN)
    p.user.findFirst.mockResolvedValueOnce({ role: UserRole.VIEWER }).mockResolvedValueOnce(null)
    expect(await addRollMarker(4, 9)).toEqual({ error: "User is not a teacher or event organiser" })
    expect(await addRollMarker(4, 9)).toEqual({ error: "User not found" })
    expect(p.user.findFirst.mock.calls[0][0].where).toEqual({ id: 9, archivedAt: null })
  })
  it("assigns an organiser idempotently under the class lock", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
    p.sundaySchoolRollMarker.createMany.mockResolvedValue({ count: 1 })
    expect(await addRollMarker(4, 9)).toBeUndefined()
    expect(p.sundaySchoolRollMarker.createMany).toHaveBeenCalledWith({ data: [{ classId: 4, userId: 9 }], skipDuplicates: true })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ROLL_MARKER_ADDED", "SundaySchoolClass", 4, { targetUserId: 9 })
    expect(revalidatePath).toHaveBeenCalledWith("/my-classes")
  })
  it.each([UserRole.TEACHER, UserRole.EVENT_ORGANISER])("a HEADMASTER assigns a %s login", async (target) => {
    as(UserRole.HEADMASTER)
    p.user.findFirst.mockResolvedValue({ role: target })
    p.sundaySchoolRollMarker.createMany.mockResolvedValue({ count: 1 })
    expect(await addRollMarker(4, 9)).toBeUndefined()
    expect(p.sundaySchoolRollMarker.createMany).toHaveBeenCalledWith({ data: [{ classId: 4, userId: 9 }], skipDuplicates: true })
  })
  it("refuses marker changes once the class is archived under the lock", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
    locks([], false)
    expect(await addRollMarker(4, 9)).toEqual({ error: "Class not found" })
    expect(p.sundaySchoolRollMarker.createMany).not.toHaveBeenCalled()
  })
  it("AUD-5-30: removes a marker from an archived class or a locked year", async () => {
    p.sundaySchoolRollMarker.deleteMany.mockResolvedValue({ count: 1 })
    for (const [classLive, yearLocked] of [[false, false], [true, true]] as const) {
      p.sundaySchoolRollMarker.deleteMany.mockClear()
      ;(logAuditTx as jest.Mock).mockClear()
      locks([], classLive, true, yearLocked)
      p.sundaySchoolClass.findFirst.mockResolvedValue(null)
      expect(await removeRollMarker(4, 9)).toBeUndefined()
      expect(p.sundaySchoolRollMarker.deleteMany).toHaveBeenCalledWith({ where: { classId: 4, userId: 9 } })
      expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ROLL_MARKER_REMOVED", "SundaySchoolClass", 4, { targetUserId: 9 })
    }
  })
  it("an already-assigned marker writes no audit row", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
    p.sundaySchoolRollMarker.createMany.mockResolvedValue({ count: 0 })
    expect(await addRollMarker(4, 9)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("returns the audit error when assigning or removing a marker fails to audit", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.EVENT_ORGANISER })
    p.sundaySchoolRollMarker.createMany.mockResolvedValue({ count: 1 })
    p.sundaySchoolRollMarker.deleteMany.mockResolvedValue({ count: 1 })
    for (let i = 0; i < 2; i++) (logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await addRollMarker(4, 9)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await removeRollMarker(4, 9)).toEqual({ error: AUDIT_FAILED_ERROR })
  })
  it("removing a marker that is not assigned writes no audit row", async () => {
    p.sundaySchoolRollMarker.deleteMany.mockResolvedValue({ count: 0 })
    expect(await removeRollMarker(4, 9)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("removes with deleteMany", async () => {
    p.sundaySchoolRollMarker.deleteMany.mockResolvedValue({ count: 1 })
    expect(await removeRollMarker(4, 9)).toBeUndefined()
    expect(p.sundaySchoolRollMarker.deleteMany).toHaveBeenCalledWith({ where: { classId: 4, userId: 9 } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ROLL_MARKER_REMOVED", "SundaySchoolClass", 4, { targetUserId: 9 })
  })
})

describe("scanBadge", () => {
  const badge = () => signBadge(3)
  const D = "2026-10-11"
  beforeEach(() => {
    p.sundaySchoolEnrolment.findFirst.mockResolvedValue({ person: { firstName: "Ann", lastName: "Lee" } })
    p.sundaySchoolAttendance.findUnique.mockResolvedValue(null)
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 1 })
    p.sundaySchoolAttendance.updateMany.mockResolvedValue({ count: 1 })
  })
  it("refuses an unauthorised role and a non-marker", async () => {
    as(UserRole.VIEWER)
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Unauthorized" })
    as(UserRole.TEACHER)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Unauthorized" })
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
  })
  it("rejects a forged or foreign payload without touching the DB", async () => {
    expect(await scanBadge(4, D, "ss1.3.AAAAAAAAAAAAAAAAAAAAAA")).toEqual({ error: "Invalid badge" })
    expect(await scanBadge(4, D, "REG-123")).toEqual({ error: "Invalid badge" })
    expect(p.sundaySchoolEnrolment.findFirst).not.toHaveBeenCalled()
  })
  it("refuses a child not enrolled in this class", async () => {
    locks([])
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Not in this class" })
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
  })
  it("looks the child up in this class, live people only", async () => {
    await scanBadge(4, D, badge())
    expect(p.sundaySchoolEnrolment.findFirst).toHaveBeenCalledWith({
      where: { classId: 4, personId: 3, person: { archivedAt: null, role: "CHILD" } },
      select: { person: { select: { firstName: true, lastName: true } } },
    })
  })
  it("refuses an adult badge: no CHILD-role enrolment row, nothing written", async () => {
    p.sundaySchoolEnrolment.findFirst.mockResolvedValue(null)
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Not in this class" })
    expect(p.sundaySchoolEnrolment.findFirst.mock.calls[0][0].where.person.role).toBe("CHILD")
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
  })
  it("refuses an archived person (no live enrolment row) and writes nothing", async () => {
    p.sundaySchoolEnrolment.findFirst.mockResolvedValue(null)
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Not in this class" })
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.updateMany).not.toHaveBeenCalled()
  })
  it("errors rather than claiming Present when the Absent row vanishes mid-scan", async () => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValueOnce({ status: "ABSENT" }).mockResolvedValueOnce(null)
    p.sundaySchoolAttendance.updateMany.mockResolvedValue({ count: 0 })
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Could not mark the badge, please scan again" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses a locked year", async () => {
    locks([3], true, true, true)
    expect(await scanBadge(4, D, badge())).toEqual({ error: "This school year is locked — it can no longer be changed" })
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
  })
  it("marks an unmarked child present with a conditional insert", async () => {
    expect(await scanBadge(4, D, badge())).toEqual({ name: "Ann Lee", outcome: "marked", status: "PRESENT" })
    expect(p.sundaySchoolAttendance.createMany).toHaveBeenCalledWith({ data: [{ sessionId: 55, personId: 3, status: "PRESENT", markedById: 1 }], skipDuplicates: true })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_ATTENDANCE_MARKED", "SundaySchoolClass", 4, { date: D, personId: 3, status: "PRESENT", previousStatus: null })
  })
  it("promotes Absent to Present only where the row is still Absent", async () => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ status: "ABSENT" })
    expect(await scanBadge(4, D, badge())).toMatchObject({ outcome: "marked" })
    expect(p.sundaySchoolAttendance.updateMany).toHaveBeenCalledWith({ where: { sessionId: 55, personId: 3, status: "ABSENT" }, data: { status: "PRESENT", markedById: 1 } })
  })
  it.each(["PRESENT", "LATE"])("leaves an existing %s mark alone", async (status) => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ status })
    expect(await scanBadge(4, D, badge())).toEqual({ name: "Ann Lee", outcome: "already", status })
    expect(p.sundaySchoolAttendance.createMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolAttendance.updateMany).not.toHaveBeenCalled()
  })
  it("asks for a retry when the reread still shows Absent after the conditional update missed", async () => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValue({ status: "ABSENT" })
    p.sundaySchoolAttendance.updateMany.mockResolvedValue({ count: 0 })
    expect(await scanBadge(4, D, badge())).toEqual({ error: "Could not mark the badge, please scan again" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("keeps a Late set by a concurrent write after the Absent read (no overwrite)", async () => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValueOnce({ status: "ABSENT" }).mockResolvedValueOnce({ status: "LATE" })
    p.sundaySchoolAttendance.updateMany.mockResolvedValue({ count: 0 })
    expect(await scanBadge(4, D, badge())).toEqual({ name: "Ann Lee", outcome: "already", status: "LATE" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("keeps a mark inserted by a concurrent write after the unmarked read", async () => {
    p.sundaySchoolAttendance.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "LATE" })
    p.sundaySchoolAttendance.createMany.mockResolvedValue({ count: 0 })
    expect(await scanBadge(4, D, badge())).toEqual({ name: "Ann Lee", outcome: "already", status: "LATE" })
    expect(p.sundaySchoolAttendance.updateMany).not.toHaveBeenCalled()
  })
})
