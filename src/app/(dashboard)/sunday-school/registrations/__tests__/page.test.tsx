import { renderToStaticMarkup } from "react-dom/server"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn((to: string) => { throw new Error(`redirect:${to}`) }) }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolRegistration: { findMany: jest.fn() },
    sundaySchoolClass: { findMany: jest.fn() },
    sundaySchoolYearLock: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ findRegistrationMatches: jest.fn() }))
jest.mock("@/lib/sundaySchoolRegistration", () => ({ readRegistrationPayload: jest.fn() }))
jest.mock("../RegistrationReview", () => ({
  RegistrationReview: ({ reg }: { reg: { id: number; unreadable?: boolean; submitted: string; matches?: unknown; children?: { medicalNotes: string | null; medicalWithheld?: boolean }[] } }) =>
    `<review id=${reg.id} unreadable=${Boolean(reg.unreadable)} submitted=${reg.submitted} matchesFailed=${reg.matches === null} health=${reg.children?.[0]?.medicalNotes ?? "none"} withheld=${Boolean(reg.children?.[0]?.medicalWithheld)}>`,
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAudit } from "@/lib/audit"
import { findRegistrationMatches } from "@/lib/actions/sundaySchoolRegistration"
import { readRegistrationPayload } from "@/lib/sundaySchoolRegistration"
import Page from "../page"

const regFind = prisma.sundaySchoolRegistration.findMany as jest.Mock
const payload = {
  parent: { firstName: "Pat", lastName: "Example", email: "p@example.com", mobile: "0400" },
  emergencyContact: { name: "A", phone: "1" }, photoConsent: true, notes: null,
  children: [{ firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", grade: "Y2", medicalNotes: null }],
}
const row = (id: number, createdAt = new Date("2026-12-11T14:30:00Z")) => ({ id, payload: "x", createdAt })

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role: "ADMIN" } })
  ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
  ;(readRegistrationPayload as jest.Mock).mockReturnValue(payload)
  ;(findRegistrationMatches as jest.Mock).mockResolvedValue([])
})

const render = async () => renderToStaticMarkup(await Page())

it("shows the submitted date in Sydney time, not UTC (14:30Z on the 11th is the 12th in Sydney)", async () => {
  regFind.mockResolvedValue([row(1)])
  expect(await render()).toContain("submitted=2026-12-12")
})

it("keeps an unreadable registration in the queue so it can be rejected", async () => {
  regFind.mockResolvedValue([row(1), row(2)])
  ;(readRegistrationPayload as jest.Mock).mockImplementationOnce(() => { throw new Error("bad") }).mockReturnValueOnce(payload)
  const html = await render()
  expect(html).toContain("id=1 unreadable=true")
  expect(html).toContain("id=2 unreadable=false")
  expect(html).not.toContain("No pending registrations")
})

it("still shows a readable registration when the family match lookup fails", async () => {
  regFind.mockResolvedValue([row(1)])
  ;(findRegistrationMatches as jest.Mock).mockRejectedValue(new Error("db"))
  const html = await render()
  expect(html).toContain("id=1 unreadable=false")
  // A failed lookup is its own state, not "no matches", so the review can block create-mode approval.
  expect(html).toContain("matchesFailed=true")
})

it("fetches one more than the cap and warns when the queue is truncated", async () => {
  regFind.mockResolvedValue(Array.from({ length: 51 }, (_, i) => row(i + 1)))
  const html = await render()
  expect(regFind.mock.calls[0][0].take).toBe(51)
  expect(html).toContain("Showing the oldest 50")
  expect(html).not.toContain("id=51 ")
})

it("audits the read with counts only, no names or values", async () => {
  regFind.mockResolvedValue([row(1)])
  await render()
  expect(logAudit).toHaveBeenCalledWith(7, "SS_REGISTRATIONS_VIEWED", "SundaySchoolRegistration", undefined, { rowCount: 1, childCount: 1, truncated: false })
})

it("redirects a Headmaster home without reading anything", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role: "HEADMASTER" } })
  await expect(Page()).rejects.toThrow("redirect:/")
  expect(regFind).not.toHaveBeenCalled()
})

describe("children's health notes", () => {
  const withMedical = { ...payload, children: [{ ...payload.children[0], medicalNotes: "peanut allergy" }] }

  it.each(["ADMIN", "PASTOR"])("shows them to %s", async (role) => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role } })
    ;(readRegistrationPayload as jest.Mock).mockReturnValue(withMedical)
    regFind.mockResolvedValue([row(1)])
    expect(await render()).toContain("health=peanut allergy withheld=false")
  })

  it("withholds the text from OFFICE_ADMIN and only flags that notes exist", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role: "OFFICE_ADMIN" } })
    ;(readRegistrationPayload as jest.Mock).mockReturnValue(withMedical)
    regFind.mockResolvedValue([row(1)])
    const html = await render()
    expect(html).not.toContain("peanut")
    expect(html).toContain("health=none withheld=true")
  })
})

it("leaves anonymised requests out of the queue", async () => {
  regFind.mockResolvedValue([])
  await render()
  expect(regFind.mock.calls[0][0].where).toEqual({ status: "PENDING", anonymizedAt: null })
})
