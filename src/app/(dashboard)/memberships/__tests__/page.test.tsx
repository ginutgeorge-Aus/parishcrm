/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"
import MembershipsInbox from "../page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { redirect } from "next/navigation"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("REDIRECT")
  }),
}))
jest.mock("@/lib/membershipSettings", () => ({ getMembershipSettings: jest.fn().mockResolvedValue({ parishFields: false, minDues: null }) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    groupAddRequest: { findMany: jest.fn().mockResolvedValue([]) },
    membershipApplication: { findMany: jest.fn(), count: jest.fn() },
  },
}))

beforeEach(() => jest.clearAllMocks())

const sp = (o: Record<string, string> = {}) => Promise.resolve(o)

it("redirects a VIEWER away from the queue", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "3", role: "VIEWER" } })
  await expect(MembershipsInbox({ searchParams: sp() })).rejects.toThrow("REDIRECT")
  expect(redirect).toHaveBeenCalledWith("/")
  expect(prisma.membershipApplication.findMany).not.toHaveBeenCalled()
})

it("lists pending applications for an ADMIN", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.membershipApplication.findMany as jest.Mock).mockResolvedValue([
    { id: 7, applicantName: "John Miller", createdAt: new Date("2026-07-09"), status: "PENDING" },
  ])
  ;(prisma.membershipApplication.count as jest.Mock).mockResolvedValue(1)

  const el = await MembershipsInbox({ searchParams: sp() })
  expect(el).toBeTruthy()
  expect(redirect).not.toHaveBeenCalled()
  expect(prisma.membershipApplication.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { status: "PENDING" } }),
  )
})

it("shows pending group add requests on the pending tab only", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
  ;(prisma.membershipApplication.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.membershipApplication.count as jest.Mock).mockResolvedValue(0)
  const gar = (prisma as unknown as { groupAddRequest: { findMany: jest.Mock } }).groupAddRequest
  gar.findMany.mockResolvedValue([{
    id: 5, createdAt: new Date("2026-12-01"), group: { id: 4, name: "Choir" },
    person: { firstName: "Ann", lastName: "Lee", family: { name: "Lee" } }, requestedBy: { name: "Leader One" },
  }])
  const el = await MembershipsInbox({ searchParams: sp() })
  expect(gar.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "PENDING" }) }))
  const html = renderToStaticMarkup(el)
  expect(html).toContain("Ann Lee")
  expect(html).toContain("Choir")
  expect(html).toContain("Leader One")
  gar.findMany.mockClear()
  await MembershipsInbox({ searchParams: sp({ status: "APPROVED" }) })
  expect(gar.findMany).not.toHaveBeenCalled()
})
