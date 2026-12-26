/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    sundaySchoolClass: { findFirst: jest.fn() },
    sundaySchoolExam: { findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    sundaySchoolExamResult: { upsert: jest.fn(), deleteMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
  return { prisma: m }
})
jest.mock("@/lib/sundaySchoolAccess", () => ({ canMarkRoll: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"
import { revalidatePath } from "next/cache"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { createExam, updateExam, archiveExam, restoreExam, setExamScore } from "@/lib/actions/sundaySchoolExam"

const as = (role: UserRole) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const p = prisma as unknown as {
  sundaySchoolClass: { findFirst: jest.Mock }
  sundaySchoolExam: { findFirst: jest.Mock; create: jest.Mock; updateMany: jest.Mock; count: jest.Mock }
  sundaySchoolExamResult: { upsert: jest.Mock; deleteMany: jest.Mock; count: jest.Mock; findUnique: jest.Mock }
  $queryRaw: jest.Mock
}
const LOCKED = "This school year is locked — it can no longer be changed"
/** Lock queries: class live, year lock, exam row (total as locked in-tx), enrolment rows. */
const locks = (enrolled: number[], yearLocked = false, lockedTotal: string | null = "100.00") =>
  p.$queryRaw.mockImplementation((sql: TemplateStringsArray) => {
    const q = sql.join("?")
    if (q.includes('FROM "SundaySchoolYearLock"')) return Promise.resolve(yearLocked ? [{ year: 2026 }] : [])
    if (q.includes('FROM "SundaySchoolClass"')) return Promise.resolve([{ id: 4, year: 2026 }])
    if (q.includes('FROM "SundaySchoolExam"')) return Promise.resolve(lockedTotal === null ? [] : [{ id: 9, totalMarks: lockedTotal }])
    return Promise.resolve(enrolled.map((personId) => ({ personId })))
  })
const form = (o: Record<string, string> = {}) => {
  const f = new FormData()
  for (const [k, v] of Object.entries({ name: "Term 1", date: "2026-03-01", totalMarks: "100", ...o })) f.set(k, v)
  return f
}

beforeEach(() => {
  jest.clearAllMocks()
  as(UserRole.ADMIN)
  ;(canMarkRoll as jest.Mock).mockResolvedValue(true)
  p.sundaySchoolClass.findFirst.mockResolvedValue({ id: 4, year: 2026 })
  p.sundaySchoolExam.findFirst.mockResolvedValue({ id: 9, classId: 4, totalMarks: { toString: () => "100.00" } })
  p.sundaySchoolExam.create.mockResolvedValue({ id: 9 })
  p.sundaySchoolExam.updateMany.mockResolvedValue({ count: 1 })
  p.sundaySchoolExam.count.mockResolvedValue(0)
  p.sundaySchoolExamResult.count.mockResolvedValue(0)
  p.sundaySchoolExamResult.findUnique.mockResolvedValue(null)
  locks([3])
})

describe("setExamScore", () => {
  it("stores 0 as a real row with markedById", async () => {
    expect(await setExamScore(9, 3, "0")).toBeUndefined()
    expect(p.sundaySchoolExamResult.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: { examId: 9, personId: 3, score: "0", markedById: 1 },
      update: { score: "0", markedById: 1 },
    }))
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_EXAM_SCORE_SET", "SundaySchoolExam", 9, { personId: 3, previousScore: null, newScore: "0", cleared: false })
  })
  it("audits the previous and new score on overwrite and clear", async () => {
    p.sundaySchoolExamResult.findUnique.mockResolvedValue({ score: { toString: () => "40.00" } })
    p.sundaySchoolExamResult.deleteMany.mockResolvedValue({ count: 1 })
    await setExamScore(9, 3, "55")
    expect(logAuditTx).toHaveBeenLastCalledWith(expect.anything(), 1, "SS_EXAM_SCORE_SET", "SundaySchoolExam", 9, { personId: 3, previousScore: "40.00", newScore: "55", cleared: false })
    await setExamScore(9, 3, "")
    expect(logAuditTx).toHaveBeenLastCalledWith(expect.anything(), 1, "SS_EXAM_SCORE_SET", "SundaySchoolExam", 9, { personId: 3, previousScore: "40.00", newScore: null, cleared: true })
  })
  it("refuses a non-string score instead of clearing the mark (AUD-5-28)", async () => {
    for (const bad of [null, undefined, 5, {}, ["1"]]) {
      expect(await setExamScore(9, 3, bad as unknown as string)).toMatchObject({ error: expect.any(String) })
    }
    expect(p.sundaySchoolExamResult.deleteMany).not.toHaveBeenCalled()
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
  })
  it("rejects negative, over total, >2dp, non-numeric", async () => {
    for (const bad of ["-1", "101", "7.555", "abc"]) {
      expect(await setExamScore(9, 3, bad)).toMatchObject({ error: expect.any(String) })
    }
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
  })
  it("clearing a score that does not exist writes no audit row", async () => {
    p.sundaySchoolExamResult.deleteMany.mockResolvedValue({ count: 0 })
    expect(await setExamScore(9, 3, "")).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("returns the audit error when the score audit write fails", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await setExamScore(9, 3, "55")).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("blank clears (deletes the row)", async () => {
    p.sundaySchoolExamResult.deleteMany.mockResolvedValue({ count: 1 })
    expect(await setExamScore(9, 3, "")).toBeUndefined()
    expect(p.sundaySchoolExamResult.deleteMany).toHaveBeenCalledWith({ where: { examId: 9, personId: 3 } })
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
  })
  it("stores a leading-zero score normalised", async () => {
    expect(await setExamScore(9, 3, "0000012")).toBeUndefined()
    expect(p.sundaySchoolExamResult.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: { score: "12", markedById: 1 },
    }))
  })
  it("re-checks the score against the total locked in the transaction (concurrent lower)", async () => {
    // Guard read 100, but updateExam committed a total of 10 before our FOR SHARE.
    locks([3], false, "10.00")
    expect(await setExamScore(9, 3, "50")).toEqual({ error: "Score cannot be more than the total (10.00)" })
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
    const examLock = p.$queryRaw.mock.calls.map(([sql]) => (sql as TemplateStringsArray).join("?"))
      .find((q) => q.includes('FROM "SundaySchoolExam"'))
    expect(examLock).toContain("FOR SHARE")
  })
  it("maps the score-vs-total trigger's check_violation (23514) to a friendly error", async () => {
    p.sundaySchoolExamResult.upsert.mockRejectedValueOnce(Object.assign(new Error("score 50 exceeds exam total 10"), { code: "23514" }))
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Score cannot exceed the exam's total marks" })
  })
  it("maps an unwrapped adapter error (cause.originalCode 23514) to the friendly error", async () => {
    p.sundaySchoolExamResult.upsert.mockRejectedValueOnce(
      Object.assign(new Error("DriverAdapterError"), { name: "DriverAdapterError", cause: { originalCode: "23514" } }),
    )
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Score cannot exceed the exam's total marks" })
  })
  it("exam archived after the guard gives Exam not found", async () => {
    locks([3], false, null)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Exam not found" })
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
  })
  it("rejects an unenrolled child", async () => {
    locks([])
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Child is not in this class" })
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("rejects a locked year", async () => {
    locks([3], true)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: LOCKED })
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
    expect(p.sundaySchoolExamResult.deleteMany).not.toHaveBeenCalled()
  })
  it("rejects a teacher of another class", async () => {
    as(UserRole.TEACHER)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Unauthorized" })
    expect(canMarkRoll).toHaveBeenCalledWith(1, 4, UserRole.TEACHER)
    expect(p.sundaySchoolExamResult.upsert).not.toHaveBeenCalled()
  })
  it("rejects VIEWER and unknown exam", async () => {
    as(UserRole.VIEWER)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Unauthorized" })
    as(UserRole.ADMIN)
    p.sundaySchoolExam.findFirst.mockResolvedValue(null)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Exam not found" })
  })
  it("gives a teacher the same Unauthorized for a missing exam as for another class's exam", async () => {
    as(UserRole.TEACHER)
    p.sundaySchoolExam.findFirst.mockResolvedValue(null)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Unauthorized" })
    p.sundaySchoolExam.findFirst.mockResolvedValue({ id: 9, classId: 4, totalMarks: { toString: () => "100.00" } })
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await setExamScore(9, 3, "5")).toEqual({ error: "Unauthorized" })
  })
})

describe("createExam / updateExam / archiveExam", () => {
  it("creates with the class year and audits", async () => {
    expect(await createExam(4, undefined, form())).toBeUndefined()
    expect(p.sundaySchoolExam.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { classId: 4, year: 2026, name: "Term 1", date: new Date("2026-03-01T00:00:00.000Z"), totalMarks: "100" },
    }))
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_EXAM_CREATED", "SundaySchoolExam", 9, expect.any(Object))
  })
  it("create, update and archive return the audit error when the audit write fails", async () => {
    for (let i = 0; i < 3; i++) (logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    p.sundaySchoolExam.updateMany.mockResolvedValue({ count: 1 })
    expect(await createExam(4, undefined, form())).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await updateExam(9, undefined, form())).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(await archiveExam(9)).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it("update and archive write no audit row when the guarded update matches 0 rows", async () => {
    p.sundaySchoolExam.updateMany.mockResolvedValue({ count: 0 })
    expect(await updateExam(9, undefined, form())).toEqual({ error: "Exam not found" })
    expect(await archiveExam(9)).toEqual({ error: "Exam not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("normalises a leading-zero total", async () => {
    expect(await createExam(4, undefined, form({ totalMarks: "0000100" }))).toBeUndefined()
    expect(p.sundaySchoolExam.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ totalMarks: "100" }) }))
  })
  it("rejects a duplicate name+date under the class FOR UPDATE lock", async () => {
    p.sundaySchoolExam.count.mockResolvedValue(1)
    expect(await createExam(4, undefined, form())).toEqual({ error: "This class already has an exam with that name on that date" })
    expect(p.sundaySchoolExam.count).toHaveBeenCalledWith({
      where: { classId: 4, year: 2026, name: { equals: "Term 1", mode: "insensitive" }, date: new Date("2026-03-01T00:00:00.000Z"), archivedAt: null },
    })
    expect(p.sundaySchoolExam.create).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
    const classLock = p.$queryRaw.mock.calls.map(([sql]) => (sql as TemplateStringsArray).join("?"))
      .find((q) => q.includes('FROM "SundaySchoolClass"') && q.includes("FOR "))
    expect(classLock).toContain("FOR UPDATE")
  })
  it("rejects bad form, date outside year, locked year, other-class teacher", async () => {
    expect(await createExam(4, undefined, form({ name: "" }))).toMatchObject({ error: expect.any(String) })
    expect(await createExam(4, undefined, form({ date: "2025-03-01" }))).toMatchObject({ error: expect.stringContaining("2026") })
    locks([3], true)
    expect(await createExam(4, undefined, form())).toEqual({ error: LOCKED })
    as(UserRole.TEACHER)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await createExam(4, undefined, form())).toEqual({ error: "Unauthorized" })
    expect(p.sundaySchoolExam.create).not.toHaveBeenCalled()
  })
  it("update locks the exam row FOR UPDATE before counting scores", async () => {
    expect(await updateExam(9, undefined, form())).toBeUndefined()
    const order = p.$queryRaw.mock.calls.map(([sql]) => (sql as TemplateStringsArray).join("?"))
    const i = order.findIndex((q) => q.includes('FROM "SundaySchoolExam"'))
    expect(order[i]).toContain("FOR UPDATE")
    expect(p.$queryRaw.mock.invocationCallOrder[i]).toBeLessThan(p.sundaySchoolExamResult.count.mock.invocationCallOrder[0])
  })
  it("update of an exam archived after the guard gives Exam not found", async () => {
    locks([3], false, null)
    expect(await updateExam(9, undefined, form())).toEqual({ error: "Exam not found" })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
  })
  it("update refuses a total below an entered score", async () => {
    p.sundaySchoolExamResult.count.mockResolvedValue(1)
    expect(await updateExam(9, undefined, form({ totalMarks: "10" }))).toEqual({ error: "Total marks is below a score already entered" })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
  })
  it("create maps a unique-index violation (P2002) to the duplicate error", async () => {
    p.sundaySchoolExam.create.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }))
    expect(await createExam(4, undefined, form())).toEqual({ error: "This class already has an exam with that name on that date" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("update maps a unique-index violation (P2002) to the duplicate error", async () => {
    p.sundaySchoolExam.updateMany.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }))
    expect(await updateExam(9, undefined, form())).toEqual({ error: "This class already has an exam with that name on that date" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("create rethrows non-unique errors", async () => {
    p.sundaySchoolExam.create.mockRejectedValue(new Error("boom"))
    await expect(createExam(4, undefined, form())).rejects.toThrow("boom")
  })
  it("update rethrows non-unique errors", async () => {
    p.sundaySchoolExam.updateMany.mockRejectedValue(new Error("boom"))
    await expect(updateExam(9, undefined, form())).rejects.toThrow("boom")
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("update rejects a duplicate name+date on another exam (excludes itself)", async () => {
    p.sundaySchoolExam.count.mockResolvedValue(1)
    expect(await updateExam(9, undefined, form())).toEqual({ error: "This class already has an exam with that name on that date" })
    expect(p.sundaySchoolExam.count).toHaveBeenCalledWith({
      where: { id: { not: 9 }, classId: 4, year: 2026, name: { equals: "Term 1", mode: "insensitive" }, date: new Date("2026-03-01T00:00:00.000Z"), archivedAt: null },
    })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("AUD-5-33: a TEACHER or EVENT_ORGANISER cannot archive an exam, managers and HEADMASTER can", async () => {
    for (const role of [UserRole.TEACHER, UserRole.EVENT_ORGANISER]) {
      as(role)
      expect(await archiveExam(9)).toEqual({ error: "Unauthorized" })
    }
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
    for (const role of [UserRole.OFFICE_ADMIN, UserRole.HEADMASTER]) {
      as(role)
      expect(await archiveExam(9)).toBeUndefined()
    }
    expect(p.sundaySchoolExam.updateMany).toHaveBeenCalledTimes(2)
  })
  it("update and archive succeed and audit; locked year refused", async () => {
    expect(await updateExam(9, undefined, form())).toBeUndefined()
    expect(await archiveExam(9)).toBeUndefined()
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_EXAM_UPDATED", "SundaySchoolExam", 9, expect.any(Object))
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_EXAM_ARCHIVED", "SundaySchoolExam", 9, expect.any(Object))
    jest.clearAllMocks()
    locks([3], true)
    expect(await archiveExam(9)).toEqual({ error: LOCKED })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
  })
})

describe("restoreExam", () => {
  beforeEach(() => {
    p.sundaySchoolExam.findFirst.mockResolvedValue({ classId: 4, year: 2026, name: "Term 1", date: new Date("2026-03-01") })
  })
  it.each([UserRole.TEACHER, UserRole.EVENT_ORGANISER, UserRole.VIEWER, UserRole.AUDITOR])("%s is rejected", async (role) => {
    as(role)
    expect(await restoreExam(9)).toEqual({ error: "Unauthorized" })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
  })
  it("rejects an invalid id and an exam that is not archived", async () => {
    expect(await restoreExam(-1)).toEqual({ error: "Invalid ID" })
    p.sundaySchoolExam.findFirst.mockResolvedValue(null)
    expect(await restoreExam(9)).toEqual({ error: "Exam not found" })
    expect(p.sundaySchoolExam.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 9, archivedAt: { not: null } } }))
  })
  it("clears archivedAt, audits and revalidates the exam pages", async () => {
    as(UserRole.HEADMASTER)
    expect(await restoreExam(9)).toBeUndefined()
    expect(p.sundaySchoolExam.updateMany).toHaveBeenCalledWith({ where: { id: 9, archivedAt: { not: null } }, data: { archivedAt: null } })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "SS_EXAM_RESTORED", "SundaySchoolExam", 9, { classId: 4 })
    expect(revalidatePath).toHaveBeenCalledWith("/sunday-school/4/exams")
  })
  it("refuses when a live exam with the same name and date exists", async () => {
    p.sundaySchoolExam.count.mockResolvedValue(1)
    expect(await restoreExam(9)).toEqual({ error: "This class already has an exam with that name on that date" })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
  })
  it("checks duplicates against the exam as re-read under the class lock", async () => {
    as(UserRole.HEADMASTER)
    p.sundaySchoolExam.findFirst
      .mockResolvedValueOnce({ classId: 4, year: 2026, name: "Old", date: new Date("2026-03-01") })
      .mockResolvedValueOnce({ year: 2026, name: "Renamed", date: new Date("2026-04-01") })
    expect(await restoreExam(9)).toBeUndefined()
    expect(p.sundaySchoolExam.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ name: { equals: "Renamed", mode: "insensitive" }, date: new Date("2026-04-01") }),
    })
  })
  it("refuses a locked year and an archived class", async () => {
    locks([3], true)
    expect(await restoreExam(9)).toEqual({ error: LOCKED })
    p.sundaySchoolClass.findFirst.mockResolvedValue(null)
    expect(await restoreExam(9)).toEqual({ error: "Class not found" })
    expect(p.sundaySchoolExam.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("reports an exam restored by someone else without auditing", async () => {
    p.sundaySchoolExam.updateMany.mockResolvedValue({ count: 0 })
    expect(await restoreExam(9)).toEqual({ error: "Exam not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})
