/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({ prisma: { sundaySchoolClass: { findUnique: jest.fn() } } }))

import { prisma } from "@/lib/prisma"
import { classYear, loadReportInput } from "@/lib/sundaySchoolReportsLoad"

const findUnique = prisma.sundaySchoolClass.findUnique as jest.Mock
const dec = (s: string) => ({ toString: () => s })
const from = new Date("2026-01-01T00:00:00Z")
const to = new Date("2026-12-31T00:00:00Z")

beforeEach(() => jest.clearAllMocks())

describe("loadReportInput", () => {
  it("queries non-archived CHILD enrolments by name, sessions and live exams inside the date range", async () => {
    findUnique.mockResolvedValue(null)
    await loadReportInput(4, from, to)
    const args = findUnique.mock.calls[0][0]
    expect(args.where).toEqual({ id: 4 })
    expect(args.select.enrolments.where).toEqual({ person: { archivedAt: null, role: "CHILD" } })
    expect(args.select.enrolments.orderBy).toEqual([{ person: { lastName: "asc" } }, { person: { firstName: "asc" } }])
    expect(args.select.sessions.where).toEqual({ date: { gte: from, lte: to } })
    expect(args.select.sessions.orderBy).toEqual({ date: "asc" })
    expect(args.select.exams.where).toEqual({ archivedAt: null, date: { gte: from, lte: to } })
    expect(args.select.exams.orderBy).toEqual([{ date: "asc" }, { id: "asc" }])
  })
  it("returns null for a missing class", async () => {
    findUnique.mockResolvedValue(null)
    expect(await loadReportInput(99, from, to)).toBeNull()
  })
  it("maps rows to ReportInput, converting Decimals to strings", async () => {
    const enrolledAt = new Date("2026-01-05T00:00:00Z")
    const date = new Date("2026-02-01T00:00:00Z")
    findUnique.mockResolvedValue({
      name: "Kindy",
      enrolments: [{ enrolledAt, person: { id: 1, firstName: "Ann", lastName: "Adams" } }],
      sessions: [{ date, attendance: [{ personId: 1, status: "PRESENT" }] }],
      exams: [{ id: 9, name: "Bible", date, totalMarks: dec("50.00"), results: [{ personId: 1, score: dec("25") }] }],
    })
    expect(await loadReportInput(4, from, to)).toEqual({
      className: "Kindy",
      students: [{ personId: 1, name: "Ann Adams", enrolledAt }],
      sessions: [{ date, marks: [{ personId: 1, status: "PRESENT" }] }],
      exams: [{ id: 9, name: "Bible", date, totalMarks: "50.00", results: [{ personId: 1, score: "25" }] }],
    })
  })
})

describe("classYear", () => {
  it("returns the year, or null for a missing class", async () => {
    findUnique.mockResolvedValueOnce({ year: 2026 })
    expect(await classYear(4)).toBe(2026)
    findUnique.mockResolvedValueOnce(null)
    expect(await classYear(5)).toBeNull()
  })
})
