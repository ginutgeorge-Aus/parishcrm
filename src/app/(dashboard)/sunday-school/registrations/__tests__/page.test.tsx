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
jest.mock("../AwaitingBankTransfer", () => ({ AwaitingBankTransfer: ({ rows }: { rows: { id: number }[] }) => `<awaiting ids=${rows.map((r) => r.id).join(",")}>` }))
jest.mock("../RegistrationReview", () => ({
  RegistrationReview: ({ reg, year }: { year: number; reg: { id: number; unreadable?: boolean; submitted: string; matches?: unknown; parents?: { name: string }[]; children?: { medicalNotes: string | null; medicalWithheld?: boolean }[] } }) =>
    `<review id=${reg.id} unreadable=${Boolean(reg.unreadable)} submitted=${reg.submitted} matchesFailed=${reg.matches === null} health=${reg.children?.[0]?.medicalNotes ?? "none"} withheld=${Boolean(reg.children?.[0]?.medicalWithheld)} year=${year} parents=${reg.parents?.map((x) => x.name).join("+")}>`,
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAudit } from "@/lib/audit"
import { findRegistrationMatches } from "@/lib/actions/sundaySchoolRegistration"
import { readRegistrationPayload } from "@/lib/sundaySchoolRegistration"
import { currentSchoolYear } from "@/lib/sundaySchool"
import Page from "../page"

const regFind = prisma.sundaySchoolRegistration.findMany as jest.Mock
const payload = {
  parents: [
    { firstName: "Pat", lastName: "Example", email: "p@example.com", mobile: "0400" },
    { firstName: "Maya", lastName: "Example", email: "m@example.com", mobile: "0401" },
  ],
  address: { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" },
  emergencyContact: { name: "A", phone: "1" }, photoConsent: true, notes: null,
  children: [{ firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", grade: "Y2", medicalNotes: null }],
}
// The page runs two queries on this model: the pending queue and the approved-awaiting-transfer list.
const setRows = (pending: unknown[], awaiting: unknown[] = []) =>
  regFind.mockImplementation(async (a: { where: { status: string } }) => (a.where.status === "APPROVED" ? awaiting : pending))
const row = (id: number, createdAt = new Date("2026-12-11T14:30:00Z")) => ({ id, payload: "x", createdAt })

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role: "ADMIN" } })
  ;(prisma.sundaySchoolClass.findMany as jest.Mock).mockResolvedValue([])
  ;(readRegistrationPayload as jest.Mock).mockReturnValue(payload)
  ;(findRegistrationMatches as jest.Mock).mockResolvedValue([])
})

const render = async (q: { page?: string; apage?: string } = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(q) }))

it("shows the submitted date in Sydney time, not UTC (14:30Z on the 11th is the 12th in Sydney)", async () => {
  setRows([row(1)])
  expect(await render()).toContain("submitted=2026-12-12")
})

it("passes both parents, father first, and the registration year to the review", async () => {
  regFind.mockResolvedValue([row(1)])
  const html = await render()
  expect(html).toContain("parents=Pat Example+Maya Example")
  expect(html).toContain(`year=${currentSchoolYear()}`)
})

it("passes a legacy single-parent registration through as one parent", async () => {
  regFind.mockResolvedValue([row(1)])
  // The raw stored shape (`parent`, not `parents`) goes through the real schema, so a normalisation regression fails here.
  const { sundaySchoolRegistrationSchema } = jest.requireActual("@/lib/sundaySchoolRegistrationSchema")
  const { parents, ...rest } = payload
  const legacy = { ...rest, privacyConsent: true, parent: parents[0], children: rest.children.map((c) => ({ ...c, gender: "MALE" })) }
  ;(readRegistrationPayload as jest.Mock).mockImplementation(() => sundaySchoolRegistrationSchema.parse(legacy))
  expect(await render()).toContain("parents=Pat Example&gt;")
})

it("keeps an unreadable registration in the queue so it can be rejected", async () => {
  setRows([row(1), row(2)])
  ;(readRegistrationPayload as jest.Mock).mockImplementationOnce(() => { throw new Error("bad") }).mockReturnValueOnce(payload)
  const html = await render()
  expect(html).toContain("id=1 unreadable=true")
  expect(html).toContain("id=2 unreadable=false")
  expect(html).not.toContain("No pending registrations")
})

it("still shows a readable registration when the family match lookup fails", async () => {
  setRows([row(1)])
  ;(findRegistrationMatches as jest.Mock).mockRejectedValue(new Error("db"))
  const html = await render()
  expect(html).toContain("id=1 unreadable=false")
  // A failed lookup is its own state, not "no matches", so the review can block create-mode approval.
  expect(html).toContain("matchesFailed=true")
})

it("fetches one more than the cap and warns when the queue is truncated", async () => {
  setRows(Array.from({ length: 51 }, (_, i) => row(i + 1)))
  const html = await render()
  expect(regFind.mock.calls[0][0].take).toBe(51)
  expect(html).toContain("Showing pending requests 1 to 50")
  expect(html).not.toContain("id=51 ")
  // A way to see more: a Next link to page 2.
  expect(html).toContain('href="?page=2"')
  expect(html).not.toContain("Previous")
})

it("pages through the queue: page 2 skips the first 50 and links back", async () => {
  setRows([row(51), row(52)])
  const html = await render({ page: "2" })
  const q = regFind.mock.calls.map((c) => c[0]).find((a) => a.where.status === "PENDING")
  expect(q.skip).toBe(50)
  expect(q.take).toBe(51)
  expect(html).toContain("Showing pending requests 51 to 52")
  expect(html).toContain('href="?"')
  expect(html).not.toContain("Next 50")
})

it.each(["0", "abc", "-1", "99999"])("reads page %p as page 1", async (page) => {
  setRows([row(1)])
  await render({ page })
  const q = regFind.mock.calls.map((c) => c[0]).find((a) => a.where.status === "PENDING")
  expect(q.skip).toBe(0)
})

it("shows a Next link for the awaiting-bank list when more than 50 wait, and shows only 50", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, parentName: "P", feeCents: 5000, createdAt: new Date("2026-12-11T14:30:00Z") }))
  setRows([], many)
  const html = await render()
  expect(html).toContain('href="?apage=2"')
  expect(html).toContain(`awaiting ids=${Array.from({ length: 50 }, (_, i) => i + 1).join(",")}`)
  expect(html).not.toContain(",51")
})

it("shows an empty state when the awaiting-bank page is past the last row", async () => {
  setRows([], [])
  const html = await render({ apage: "2" })
  expect(html).toContain("No awaiting bank transfers on this page")
  expect(await render()).not.toContain("No awaiting bank transfers on this page")
})

it("audits the read with counts only, no names or values", async () => {
  setRows([row(1)])
  await render()
  expect(logAudit).toHaveBeenCalledWith(7, "SS_REGISTRATIONS_VIEWED", "SundaySchoolRegistration", undefined, { rowCount: 1, childCount: 1, truncated: false, page: 1 })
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
    setRows([row(1)])
    expect(await render()).toContain("health=peanut allergy withheld=false")
  })

  it("withholds the text from OFFICE_ADMIN and only flags that notes exist", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role: "OFFICE_ADMIN" } })
    ;(readRegistrationPayload as jest.Mock).mockReturnValue(withMedical)
    setRows([row(1)])
    const html = await render()
    expect(html).not.toContain("peanut")
    expect(html).toContain("health=none withheld=true")
  })
})

it("leaves anonymised requests out of the queue", async () => {
  setRows([])
  await render()
  expect(regFind.mock.calls[0][0].where).toEqual({ status: "PENDING", anonymizedAt: null })
})

it("lists approved requests still owing a bank transfer, so Mark paid stays reachable after approval", async () => {
  setRows([], [{ id: 8, parentName: "Pat Example", feeCents: 5000, createdAt: new Date("2026-12-11T14:30:00Z") }])
  const html = await render()
  expect(html).toContain("awaiting ids=8")
  const awaitingQuery = regFind.mock.calls.map((c) => c[0]).find((a) => a.where.status === "APPROVED")
  expect(awaitingQuery.where).toEqual({ status: "APPROVED", paymentMethod: "BANK_TRANSFER", paymentStatus: "UNPAID", anonymizedAt: null })
  expect(awaitingQuery.select).not.toHaveProperty("payload")
})

it("orders both queues by createdAt then id, so rows with equal timestamps page stably", async () => {
  setRows([row(1)], [])
  await render()
  for (const status of ["PENDING", "APPROVED"]) {
    const q = regFind.mock.calls.map((c) => c[0]).find((a) => a.where.status === status)
    expect(q.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }])
  }
})

it("hides the 'Showing ... to ...' line on an empty page past the end", async () => {
  setRows([])
  const html = await render({ page: "3" })
  expect(html).not.toContain("Showing pending requests")
  // Past the end is not an empty queue: work may remain on earlier pages.
  expect(html).not.toContain("No pending registrations")
  expect(html).toContain("No pending requests on this page")
})
