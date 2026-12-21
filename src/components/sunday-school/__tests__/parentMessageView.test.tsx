/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolClass: { findFirst: jest.fn() },
    sundaySchoolAttendance: { findMany: jest.fn() },
  },
}))
jest.mock("next/navigation", () => ({
  redirect: jest.fn((to: string) => { throw new Error(`REDIRECT ${to}`) }),
  notFound: jest.fn(() => { throw new Error("NOT_FOUND") }),
}))
jest.mock("@/lib/sundaySchoolAccess", () => ({ canMarkRoll: jest.fn() }))
jest.mock("@/lib/sundaySchoolYearLock", () => ({ lockedYears: jest.fn() }))
jest.mock("@/lib/sundaySchoolParents", () => ({
  ...jest.requireActual("@/lib/sundaySchoolParents"),
  loadStudentParents: jest.fn(),
}))
jest.mock("@/lib/sundaySchoolMessageHistory", () => ({ loadSsMessageHistory: jest.fn() }))
jest.mock("@/lib/actions/sundaySchoolMessage", () => ({ sendSsParentMessage: jest.fn() }))
jest.mock("@/components/sunday-school/ParentMessageForm", () => ({
  ParentMessageForm: (p: { students: { name: string; skipLabel: string | null }[]; preselected: number[] }) => (
    <div data-testid="form" data-preselected={p.preselected.join(",")}>
      {p.students.map((s) => `${s.name}:${s.skipLabel}`).join("|")}
    </div>
  ),
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { lockedYears } from "@/lib/sundaySchoolYearLock"
import { loadStudentParents } from "@/lib/sundaySchoolParents"
import { loadSsMessageHistory } from "@/lib/sundaySchoolMessageHistory"
import { ParentMessageHistory, renderParentMessagePage } from "@/components/sunday-school/parentMessageView"

const p = prisma as unknown as {
  sundaySchoolClass: { findFirst: jest.Mock }
  sundaySchoolAttendance: { findMany: jest.Mock }
}
const params = Promise.resolve({ id: "4" })
const render = async (scope: "dashboard" | "organiser", sp: { absent?: string | string[]; sent?: string | string[]; before?: string | string[] } = {}, id = params) =>
  renderToStaticMarkup(await renderParentMessagePage(id, Promise.resolve(sp), scope))

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(canMarkRoll as jest.Mock).mockResolvedValue(true)
  p.sundaySchoolClass.findFirst.mockResolvedValue({ id: 4, name: "Year 3", year: 2026, archivedAt: null })
  ;(lockedYears as jest.Mock).mockResolvedValue(new Set())
  ;(loadStudentParents as jest.Mock).mockResolvedValue([
    { personId: 1, name: "Amy Kid", parentIds: [10], reason: null },
    { personId: 2, name: "Ben Kid", parentIds: [], reason: "NO_PARENT" },
  ])
  ;(loadSsMessageHistory as jest.Mock).mockResolvedValue({ messages: [], nextBefore: null })
  p.sundaySchoolAttendance.findMany.mockResolvedValue([])
})

describe("renderParentMessagePage", () => {
  it("sends a signed-out visitor to login", async () => {
    ;(auth as jest.Mock).mockResolvedValue(null)
    await expect(render("dashboard")).rejects.toThrow("REDIRECT /login")
  })

  it("404s a junk class id", async () => {
    await expect(render("dashboard", {}, Promise.resolve({ id: "abc" }))).rejects.toThrow("NOT_FOUND")
  })

  it("sends denied staff home but gives a denied volunteer a 404", async () => {
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    await expect(render("dashboard")).rejects.toThrow("REDIRECT /")
    await expect(render("organiser")).rejects.toThrow("NOT_FOUND")
  })

  it("404s a missing class", async () => {
    p.sundaySchoolClass.findFirst.mockResolvedValue(null)
    await expect(render("dashboard")).rejects.toThrow("NOT_FOUND")
  })

  it("shows an archived class's history read-only: no compose form, no parents loaded", async () => {
    p.sundaySchoolClass.findFirst.mockResolvedValue({ id: 4, name: "Year 3", year: 2026, archivedAt: new Date("2026-11-01T00:00:00Z") })
    ;(loadSsMessageHistory as jest.Mock).mockResolvedValue({
      messages: [{ id: 5, subject: "Old one", body: "x", createdAt: new Date("2026-10-01T01:00:00Z"), sentBy: "Sam", counts: {} }],
      nextBefore: 5,
    })
    const html = await render("dashboard", { before: "9" })
    expect(html).toContain("This class is archived")
    expect(html).toContain("Old one")
    expect(html).toContain('href="/sunday-school/4/message?before=5"')
    expect(html).not.toContain('data-testid="form"')
    expect(loadStudentParents).not.toHaveBeenCalled()
    expect(loadSsMessageHistory).toHaveBeenCalledWith(4, 9)
  })

  it("keeps a valid ?absent date in the Older messages link", async () => {
    ;(loadSsMessageHistory as jest.Mock).mockResolvedValue({ messages: [{ id: 5, subject: "S", body: "x", createdAt: new Date(), sentBy: "Sam", counts: {} }], nextBefore: 5 })
    const html = await render("dashboard", { absent: "2026-12-06" })
    expect(html).toContain('href="/sunday-school/4/message?absent=2026-12-06&amp;before=5"')
  })

  it("selects the whole class, links back to the class and shows the sent notice (staff)", async () => {
    const html = await render("dashboard", { sent: "1" })
    expect(html).toContain("Email parents · Year 3")
    expect(html).toContain('href="/sunday-school/4"')
    expect(html).toContain("← Class")
    expect(html).toContain('data-preselected="1,2"')
    expect(html).toContain("Amy Kid:null|Ben Kid:No parent in the family record")
    expect(html).toContain("Email queued.")
    expect(html).toContain("No parent emails sent yet.")
    expect(p.sundaySchoolAttendance.findMany).not.toHaveBeenCalled()
  })

  it("pre-selects only the children marked absent on a valid ?absent date (volunteer links to my-classes)", async () => {
    p.sundaySchoolAttendance.findMany.mockResolvedValue([{ personId: 2 }])
    const html = await render("organiser", { absent: "2026-12-06" })
    expect(html).toContain('data-preselected="2"')
    expect(html).toContain("Children marked absent on 2026-12-06 are selected.")
    expect(html).toContain('href="/my-classes"')
    expect(html).toContain("← My classes")
    const where = p.sundaySchoolAttendance.findMany.mock.calls[0][0].where
    expect(where.status).toBe("ABSENT")
    expect(where.session.classId).toBe(4)
    expect(where.session.date).toEqual(new Date("2026-12-06T00:00:00Z"))
  })

  it.each(["2026-02-30", "junk", ["2026-12-06"]])("ignores an invalid ?absent value %p", async (absent) => {
    const html = await render("dashboard", { absent })
    expect(html).toContain('data-preselected="1,2"')
    expect(html).not.toContain("marked absent")
    expect(p.sundaySchoolAttendance.findMany).not.toHaveBeenCalled()
  })

  it("passes a valid ?before cursor to the history and links older messages from nextBefore", async () => {
    ;(loadSsMessageHistory as jest.Mock).mockResolvedValue({
      messages: [{ id: 5, subject: "Older one", body: "x", createdAt: new Date("2026-12-01T01:00:00Z"), sentBy: "Sam", counts: {} }],
      nextBefore: 5,
    })
    const html = await render("organiser", { before: "9" })
    expect(loadSsMessageHistory).toHaveBeenCalledWith(4, 9)
    expect(html).toContain("Older one")
    expect(html).toContain('href="/my-classes/4/message?before=5"')
    expect(html).toContain("Older messages")
  })

  it.each(["abc", "0", ["9"]])("ignores a junk ?before %p", async (before) => {
    await render("dashboard", { before })
    expect(loadSsMessageHistory).toHaveBeenCalledWith(4, undefined)
  })

  it("replaces the compose form with a notice when the school year is locked, without loading parents", async () => {
    ;(lockedYears as jest.Mock).mockResolvedValue(new Set([2026]))
    const html = await render("dashboard")
    expect(html).toContain("This school year is locked")
    expect(html).not.toContain('data-testid="form"')
    expect(loadStudentParents).not.toHaveBeenCalled()
  })
})

describe("ParentMessageHistory", () => {
  it("lists newest messages with sender, per-status tally and body, never an address", () => {
    const html = renderToStaticMarkup(
      <ParentMessageHistory
        messages={[
          { id: 1, subject: "No class", body: "See you next week", createdAt: new Date("2026-12-01T01:00:00Z"), sentBy: "Sam", counts: { SENT: 2, FAILED: 1 } },
          { id: 2, subject: "Empty", body: "x", createdAt: new Date("2026-12-02T01:00:00Z"), sentBy: "Sam", counts: {} },
        ]}
      />,
    )
    expect(html).toContain("No class")
    expect(html).toContain("See you next week")
    expect(html).toMatch(/2 sent, 1 failed/i)
    expect(html).toContain("no recipients")
    expect(html).not.toContain("Older messages")
  })

  it("links to older messages only when there is a cursor and a target", () => {
    const m = [{ id: 1, subject: "S", body: "b", createdAt: new Date("2026-12-01T01:00:00Z"), sentBy: "Sam", counts: {} }]
    expect(renderToStaticMarkup(<ParentMessageHistory messages={m} nextBefore={7} olderHref="/sunday-school/4/message" />)).toContain('href="/sunday-school/4/message?before=7"')
    expect(renderToStaticMarkup(<ParentMessageHistory messages={m} nextBefore={7} olderHref="/sunday-school/4/message" absent="2026-12-06" />)).toContain('href="/sunday-school/4/message?absent=2026-12-06&amp;before=7"')
    expect(renderToStaticMarkup(<ParentMessageHistory messages={m} nextBefore={null} olderHref="/sunday-school/4/message" />)).not.toContain("Older messages")
  })
})
