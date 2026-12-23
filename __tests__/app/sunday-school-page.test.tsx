/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/featureFlags", () => ({ isFeatureOn: jest.fn().mockResolvedValue(true) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolClass: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
    person: { findMany: jest.fn() },
    auditLog: { count: jest.fn().mockResolvedValue(1) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    sundaySchoolRollMarker: { findMany: jest.fn().mockResolvedValue([]) },
    sundaySchoolSession: { findMany: jest.fn().mockResolvedValue([]) },
    sundaySchoolYearLock: { findMany: jest.fn().mockResolvedValue([]) },
    sundaySchoolRegistration: { count: jest.fn().mockResolvedValue(0) },
    sundaySchoolMessage: { findMany: jest.fn().mockResolvedValue([]) },
    sundaySchoolMessageRecipient: { groupBy: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock("next/navigation", () => ({
  redirect: jest.fn((to: string) => { throw new Error(`REDIRECT ${to}`) }),
  notFound: jest.fn(() => { throw new Error("NOT_FOUND") }),
}))
jest.mock("@/components/sunday-school/RolloverButton", () => ({
  RolloverButton: ({ fromYear }: { fromYear: number }) => <button type="button">Roll over to {fromYear + 1}</button>,
}))
jest.mock("@/lib/sundaySchoolRolloverPreview", () => ({
  loadRolloverPreview: jest.fn().mockResolvedValue({ classes: 2, teachers: 1, moved: 1, needPlacing: 0 }),
}))
jest.mock("@/components/sunday-school/RestoreButtons", () => ({
  RestoreClassButton: ({ name }: { name: string }) => <button type="button">Restore {name}</button>,
  UndoRolloverButton: ({ fromYear }: { fromYear: number }) => <button type="button">Undo roll over from {fromYear}</button>,
}))
jest.mock("@/components/sunday-school/ClassForm", () => ({ ClassForm: () => null }))
jest.mock("@/components/sunday-school/ArchiveClassButton", () => ({ ArchiveClassButton: () => null }))
jest.mock("@/components/sunday-school/TeachersPanel", () => ({
  TeachersPanel: (p: { readOnly: boolean; linkPeople?: boolean; teachers: { name: string; wwcc: string }[] }) =>
    <div data-testid="teachers" data-readonly={String(p.readOnly)} data-link={String(p.linkPeople)}>{p.teachers.map((t) => `${t.name}:${t.wwcc}`).join(",")}</div>,
}))
jest.mock("@/components/sunday-school/EnrolPanel", () => ({
  EnrolPanel: (p: { readOnly: boolean; linkPeople?: boolean; candidates: { name: string; isChild: boolean; currentClass: string | null }[] }) =>
    <div data-testid="enrol" data-readonly={String(p.readOnly)} data-link={String(p.linkPeople)}>{p.candidates.map((c) => `${c.name}:${c.isChild}:${c.currentClass}`).join(",")}</div>,
}))
jest.mock("@/components/sunday-school/RollMarkersPanel", () => ({
  RollMarkersPanel: (p: { markers: { name: string; active: boolean }[] }) =>
    <div data-testid="markers">{p.markers.map((m) => `${m.name}:${m.active}`).join(",")}</div>,
}))
jest.mock("@/lib/actions/sundaySchool", () => ({ createClass: jest.fn(), updateClass: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { isFeatureOn } from "@/lib/featureFlags"
import SundaySchoolPage from "@/app/(dashboard)/sunday-school/page"
import NewClassPage from "@/app/(dashboard)/sunday-school/new/page"
import EditClassPage from "@/app/(dashboard)/sunday-school/[id]/edit/page"
import ClassPage from "@/app/(dashboard)/sunday-school/[id]/page"
import { currentSchoolYear } from "@/lib/sundaySchool"

const as = (role: string) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const rows = [
  { id: 1, name: "Kindy", level: 0, location: "", teachers: [{ person: { firstName: "Jane", lastName: "Sample" } }], _count: { enrolments: 1 } },
  { id: 2, name: "Years 1–2", level: 1, location: "", teachers: [], _count: { enrolments: 3 } },
]
const render = async (year?: string) =>
  renderToStaticMarkup(await SundaySchoolPage({ searchParams: Promise.resolve(year ? { year } : {}) }))

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue(rows)
  ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.sundaySchoolYearLock.findMany as jest.Mock).mockResolvedValue([])
})

describe("/sunday-school", () => {
  it("redirects an AUDITOR home", async () => {
    as("AUDITOR")
    await expect(render()).rejects.toThrow("REDIRECT /")
  })

  it("shows classes to a VIEWER without edit controls", async () => {
    as("VIEWER")
    const html = await render("2026")
    expect(html).toContain("Kindy")
    expect(html).toContain("Teachers: Jane Sample")
    expect(html).toContain("3 children")
    expect(html).not.toContain("New class")
    expect(html).not.toContain("Roll over")
    expect(html).toContain('href="/sunday-school/progress?year=2026"')
    expect(prisma.sundaySchoolClass.count).not.toHaveBeenCalled()
  })

  it("shows the roll-over summary passed in ?rolled=, ignoring any other text", async () => {
    as("ADMIN")
    const summary = "Created 2 classes for 2027; moved 3 children; 1 need placing by hand"
    const ok = renderToStaticMarkup(await SundaySchoolPage({ searchParams: Promise.resolve({ year: "2027", rolled: summary }) }))
    expect(ok).toContain(summary)
    const crafted = renderToStaticMarkup(await SundaySchoolPage({ searchParams: Promise.resolve({ year: "2027", rolled: "Call 0400 000 000 to verify" }) }))
    expect(crafted).not.toContain("Call 0400")
  })

  it("shows New class and Roll over to an ADMIN while next year is empty", async () => {
    as("ADMIN")
    const html = await render("2026")
    expect(html).toContain("New class")
    expect(html).toContain("Roll over to 2027")
    expect(prisma.sundaySchoolClass.count).toHaveBeenCalledWith({ where: { year: 2027 } })
  })

  it("shows New class and Roll over to a HEADMASTER", async () => {
    as("HEADMASTER")
    const html = await render("2026")
    expect(html).toContain("New class")
    expect(html).toContain("Roll over to 2027")
  })

  it("redirects a TEACHER home (teachers use /my-classes)", async () => {
    as("TEACHER")
    await expect(render()).rejects.toThrow("REDIRECT /")
  })

  it("hides Roll over once next year has classes", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(4)
    expect(await render("2026")).not.toContain("Roll over")
  })

  it("lists archived classes with Restore for an editor only", async () => {
    as("ADMIN")
    const html = await render("2026")
    expect(html).toContain("Archived classes")
    expect(html).toContain("Restore Kindy")
    expect((prisma.sundaySchoolClass.findMany as jest.Mock).mock.calls[1][0].where).toEqual({ year: 2026, archivedAt: { not: null } })
    as("VIEWER")
    expect(await render("2026")).not.toContain("Archived classes")
  })

  it("offers Undo roll over to an admin only while the source year is locked", async () => {
    const year = currentSchoolYear()
    as("ADMIN")
    expect(await render(String(year))).not.toContain("Undo roll over")
    ;(prisma.sundaySchoolYearLock.findMany as jest.Mock).mockResolvedValue([{ year: year - 1 }])
    ;(prisma.sundaySchoolClass.count as jest.Mock).mockResolvedValue(2)
    expect(await render(String(year))).toContain(`Undo roll over from ${year - 1}`)
    // Counts every class in the year (archived too), and needs a rollover audit row (not a manual lock).
    expect(prisma.sundaySchoolClass.count).toHaveBeenCalledWith({ where: { year } })
    ;(prisma.auditLog.count as jest.Mock).mockResolvedValueOnce(0)
    expect(await render(String(year))).not.toContain("Undo roll over")
    as("HEADMASTER")
    expect(await render(String(year))).not.toContain("Undo roll over")
  })

  it("falls back to the current school year for a bad ?year=", async () => {
    as("VIEWER")
    await render("abc")
    expect((prisma.sundaySchoolClass.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ year: currentSchoolYear(), archivedAt: null })
  })

  it("shows an empty state", async () => {
    as("OFFICE_ADMIN")
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
    const html = await render("2026")
    expect(html).toContain("No classes for 2026 yet")
    expect(html.match(/New class/g)).toHaveLength(1)
    expect(html).toContain('href="/sunday-school/new?year=2026"')
  })

  it("empty state has no create action for a VIEWER", async () => {
    as("VIEWER")
    ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
    const html = await render("2026")
    expect(html).toContain("No classes for 2026 yet")
    expect(html).not.toContain("New class")
  })
})

describe("/sunday-school/new and /[id]/edit", () => {
  it("send a VIEWER back to the list", async () => {
    as("VIEWER")
    await expect(NewClassPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /sunday-school")
    await expect(EditClassPage({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("REDIRECT /sunday-school")
  })

  it("send a TEACHER back to the list, but let a HEADMASTER in", async () => {
    as("TEACHER")
    await expect(NewClassPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /sunday-school")
    await expect(EditClassPage({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("REDIRECT /sunday-school")
    as("HEADMASTER")
    const html = renderToStaticMarkup(await NewClassPage({ searchParams: Promise.resolve({}) }))
    expect(html).toContain("New class")
  })

  it("404s on a bad id or an archived class", async () => {
    as("ADMIN")
    await expect(EditClassPage({ params: Promise.resolve({ id: "x" }) })).rejects.toThrow("NOT_FOUND")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue({ id: 1, year: 2026, name: "K", level: 0, location: "", archivedAt: new Date() })
    await expect(EditClassPage({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("NOT_FOUND")
  })
})

describe("/sunday-school/[id]", () => {
  const cls = (archivedAt: Date | null = null) => ({
    id: 1, year: 2026, name: "Kindy", level: 0, location: "Hall", archivedAt,
    teachers: [{ person: { id: 2, firstName: "Jane", lastName: "Sample", clearances: [] } }],
    enrolments: [{ person: { id: 3, firstName: "Test", lastName: "Child", family: { name: "Sample" } } }],
  })
  const renderClass = async () => renderToStaticMarkup(await ClassPage({ params: Promise.resolve({ id: "1" }) }))

  it("redirects an AUDITOR home", async () => {
    as("AUDITOR")
    await expect(renderClass()).rejects.toThrow("REDIRECT /")
  })

  it("is read-only for a VIEWER and skips the candidate queries", async () => {
    as("VIEWER")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    const html = await renderClass()
    expect(html).toContain("Level 0 · Hall · 2026")
    expect(html).toContain("Jane Sample:MISSING")
    expect(html).toContain('data-readonly="true"')
    expect(html).not.toContain(">Edit<")
    expect(html).toContain(">View roll<")
    expect(html).toMatch(/href="\/sunday-school\/\d+\/progress"/)
    expect(html).not.toContain('data-testid="markers"')
    expect(prisma.person.findMany).not.toHaveBeenCalled()
    expect(prisma.sundaySchoolRollMarker.findMany).not.toHaveBeenCalled()
  })

  it("hides teacher WWCC status and skips the clearance rows when the clearances flag is off", async () => {
    as("ADMIN")
    ;(isFeatureOn as jest.Mock).mockResolvedValueOnce(false)
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    const html = await renderClass()
    expect(html).toContain("Jane Sample:null")
    const select = (prisma.sundaySchoolClass.findUnique as jest.Mock).mock.calls[0][0].select
    expect(select.teachers.select.person.select.clearances.take).toBe(0)
  })

  it("lists recent rolls with counts and shows roll markers to an editor", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.sundaySchoolRollMarker.findMany as jest.Mock).mockResolvedValueOnce([
      { user: { id: 9, name: "Vol One", email: "vol@example.com", role: "EVENT_ORGANISER" } },
      { user: { id: 8, name: "Ex Vol", email: "ex@example.com", role: "VIEWER" } },
    ])
    ;(prisma.sundaySchoolSession.findMany as jest.Mock).mockResolvedValueOnce([
      { date: new Date("2026-10-04T00:00:00.000Z"), attendance: [{ status: "PRESENT" }, { status: "LATE" }, { status: "ABSENT" }] },
    ])
    const html = await renderClass()
    expect(html).toContain(">Take roll<")
    expect(html).toContain('href="/sunday-school/1/roll?date=2026-10-04"')
    expect(html).toMatch(/Sun,? 4 Oct 2026/)
    expect(html).toContain("1 present · 1 late · 1 absent")
    expect(html).toContain("Vol One:true,Ex Vol:false")
  })

  it("shows an editor the Email parents link and the sent parent-email history (OSS-14)", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    const html = await renderClass()
    expect(html).toContain('href="/sunday-school/1/message"')
    expect(html).toContain("Parent emails")
    expect(html).toContain("No parent emails sent yet.")
  })

  it("lists sent parent emails with their tally and links older ones to the message page", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    const at = new Date("2026-12-01T01:00:00Z")
    const page = Array.from({ length: 21 }, (_, i) => ({ id: 40 - i, subject: i === 0 ? "No class Sunday" : `Older ${i}`, body: "See you soon", createdAt: at, sentBy: { name: "Sam" } }))
    ;(prisma.sundaySchoolMessage.findMany as jest.Mock).mockResolvedValueOnce(page)
    ;(prisma.sundaySchoolMessageRecipient.groupBy as jest.Mock).mockResolvedValueOnce([
      { messageId: 40, status: "SENT", _count: { _all: 2 } },
      { messageId: 40, status: "FAILED", _count: { _all: 1 } },
    ])
    const html = await renderClass()
    expect(html).toContain("No class Sunday")
    expect(html).toContain("2 sent, 1 failed")
    expect(html).not.toContain("No parent emails sent yet.")
    expect(html).toContain('href="/sunday-school/1/message?before=21"')
  })

  it("loads candidates for an editor, flagging children and current class", async () => {
    as("OFFICE_ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 4, firstName: "Amy", lastName: "Brown", role: "CHILD", family: { name: "Brown" }, sundaySchoolEnrolments: [{ class: { name: "Years 3–4" } }] }])
      .mockResolvedValueOnce([{ id: 5, firstName: "Ann", lastName: "Adams", role: "HEAD", family: { name: "Adams" }, sundaySchoolEnrolments: [] }])
    const html = await renderClass()
    // Children and adults are fetched (and capped) separately, then merged by name.
    expect(html).toContain("Ann Adams:false:null,Amy Brown:true:Years 3–4")
    expect((prisma.person.findMany as jest.Mock).mock.calls[1][0].where.role).toEqual({ equals: "CHILD" })
    expect((prisma.person.findMany as jest.Mock).mock.calls[2][0].where.role).toEqual({ not: "CHILD" })
    expect(html).toContain("Amy Brown:true:Years 3–4")
    expect(html).toContain(">Edit<")
    expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where).toEqual({
      archivedAt: null, ministryRoles: { has: "SUNDAY_SCHOOL_TEACHER" }, sundaySchoolTeaching: { none: { classId: 1 } },
    })
  })

  it("redirects a TEACHER home", async () => {
    as("TEACHER")
    await expect(renderClass()).rejects.toThrow("REDIRECT /")
  })

  it("lets a HEADMASTER manage, with TEACHER markers active and no /people links", async () => {
    as("HEADMASTER")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.sundaySchoolRollMarker.findMany as jest.Mock).mockResolvedValueOnce([
      { user: { id: 9, name: "Teach One", email: "t1@example.com", role: "TEACHER" } },
      { user: { id: 7, name: "Vol Two", email: "v2@example.com", role: "EVENT_ORGANISER" } },
    ])
    const html = await renderClass()
    expect(html).toContain(">Take roll<")
    expect(html).toContain(">Edit<")
    expect(html).toContain('data-readonly="false"')
    expect(html).toContain('data-link="false"')
    expect(html).toContain("Teach One:true,Vol Two:true")
    expect((prisma.user.findMany as jest.Mock).mock.calls[0][0].where).toEqual({
      role: { in: ["TEACHER", "EVENT_ORGANISER"] }, archivedAt: null,
    })
    // Adults' names are never queried for a HEADMASTER (children only).
    const roles = (prisma.person.findMany as jest.Mock).mock.calls.map(([a]) => a.where.role)
    expect(roles).toContainEqual({ equals: "CHILD" })
    expect(roles).not.toContainEqual({ not: "CHILD" })
  })

  it("links people pages for staff who can view people", async () => {
    as("OFFICE_ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
    expect(await renderClass()).toContain('data-link="true"')
  })

  it("offers Print badges to a manager on a locked year, where editing is off", async () => {
    as("HEADMASTER")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls())
    ;(prisma.sundaySchoolYearLock.findMany as jest.Mock).mockResolvedValueOnce([{ year: 2026 }])
    const html = await renderClass()
    expect(html).toContain("Print badges")
    expect(html).not.toContain(">Edit<")
    expect(html).toContain('data-readonly="true"')
  })

  it("hides Print badges on an archived class", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls(new Date()))
    expect(await renderClass()).not.toContain("Print badges")
  })

  it("renders an archived class read-only even for an editor", async () => {
    as("ADMIN")
    ;(prisma.sundaySchoolClass.findUnique as jest.Mock).mockResolvedValue(cls(new Date()))
    const html = await renderClass()
    expect(html).toContain("Archived")
    expect(html).not.toContain("Take roll")
    expect(html).toContain('data-readonly="true"')
    expect(prisma.person.findMany).not.toHaveBeenCalled()
  })
})

describe("/sunday-school registrations link", () => {
  beforeEach(() => {
    ;(isFeatureOn as jest.Mock).mockResolvedValue(true)
    ;(prisma.sundaySchoolRegistration.count as jest.Mock).mockResolvedValue(3)
  })

  it("shows the link with the pending count to an editor", async () => {
    as("OFFICE_ADMIN")
    const html = await render()
    expect(html).toContain('href="/sunday-school/registrations"')
    expect(html).toContain("Registrations (3)")
    expect(prisma.sundaySchoolRegistration.count).toHaveBeenCalledWith({ where: { status: "PENDING" } })
  })

  it("hides it from a Headmaster (parent contact details stay with editors)", async () => {
    as("HEADMASTER")
    expect(await render()).not.toContain("/sunday-school/registrations")
    expect(prisma.sundaySchoolRegistration.count).not.toHaveBeenCalled()
  })

  it("hides it while the registration feature is off", async () => {
    as("ADMIN")
    ;(isFeatureOn as jest.Mock).mockResolvedValue(false)
    expect(await render()).not.toContain("/sunday-school/registrations")
    expect(prisma.sundaySchoolRegistration.count).not.toHaveBeenCalled()
  })
})
