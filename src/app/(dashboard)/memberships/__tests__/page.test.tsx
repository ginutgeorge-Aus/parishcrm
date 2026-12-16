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
    membershipApplication: { findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn().mockResolvedValue([]) },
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
  const html = renderToStaticMarkup(el)
  expect(html).toContain("Membership applications")
  expect(html).toContain("John Miller")
  expect(redirect).not.toHaveBeenCalled()
  expect(prisma.membershipApplication.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { status: "PENDING" } }),
  )
})

it("flags pending applications that share an email (blind index) and no others", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.membershipApplication.findMany as jest.Mock).mockResolvedValue([
    { id: 1, applicantName: "Ann One", createdAt: new Date("2026-07-09"), status: "PENDING", emailHash: "h1" },
    { id: 2, applicantName: "Bob Two", createdAt: new Date("2026-07-10"), status: "PENDING", emailHash: "h1" },
    { id: 3, applicantName: "Cy Three", createdAt: new Date("2026-07-11"), status: "PENDING", emailHash: "h2" },
  ])
  ;(prisma.membershipApplication.count as jest.Mock).mockResolvedValue(3)
  ;(prisma.membershipApplication.groupBy as jest.Mock).mockResolvedValue([
    { emailHash: "h1", _count: { _all: 2 } },
    { emailHash: "h2", _count: { _all: 1 } },
  ])
  const html = renderToStaticMarkup(await MembershipsInbox({ searchParams: sp() }))
  const flag = "Same email as another pending application"
  const rows = html.split("<li").slice(1)
  expect(rows).toHaveLength(3)
  expect(rows[0]).toContain("Ann One")
  expect(rows[0]).toContain(flag)
  expect(rows[1]).toContain("Bob Two")
  expect(rows[1]).toContain(flag)
  expect(rows[2]).toContain("Cy Three")
  expect(rows[2]).not.toContain(flag)
  expect(prisma.membershipApplication.groupBy).toHaveBeenCalledWith(
    expect.objectContaining({ where: { status: "PENDING", emailHash: { not: null } } }),
  )
})
