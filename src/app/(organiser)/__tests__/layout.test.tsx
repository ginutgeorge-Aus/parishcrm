/** @jest-environment node */
jest.mock("next/navigation", () => ({ redirect: jest.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) }) }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("server-only", () => ({}))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn().mockResolvedValue({ name: "Test Church" }) }))
jest.mock("@/lib/featureFlags", () => ({ getEnabledFeatures: jest.fn().mockResolvedValue(new Set(["events", "sundaySchool"])) }))
jest.mock("@/components/SiteFooter", () => ({ SiteFooter: () => null }))
jest.mock("@/components/organiser/OrganiserHeader", () => ({ OrganiserHeader: () => null }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    eventManager: { count: jest.fn() },
    sundaySchoolRollMarker: { count: jest.fn() },
    groupLeaderAccess: { count: jest.fn() },
  },
}))

import OrganiserLayout from "@/app/(organiser)/layout"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

const counts = (events: number, classes: number, groups: number) => {
  ;(prisma.eventManager.count as jest.Mock).mockResolvedValue(events)
  ;(prisma.sundaySchoolRollMarker.count as jest.Mock).mockResolvedValue(classes)
  ;(prisma.groupLeaderAccess.count as jest.Mock).mockResolvedValue(groups)
}

/** Header props the layout passes (the header element is the first child of the root div). */
async function headerProps(role: string) {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "7", role } })
  const tree = await OrganiserLayout({ children: null })
  return (tree.props.children[0] as { props: Record<string, unknown> }).props
}

describe("organiser layout nav", () => {
  it("hides Events and Classes and uses a neutral title for a groups-only login", async () => {
    counts(0, 0, 2)
    const p = await headerProps("EVENT_ORGANISER")
    expect(p.showEvents).toBe(false)
    expect(p.showClasses).toBe(false)
    expect(p.showGroups).toBe(true)
    expect(p.home).toEqual({ href: "/my-groups", label: "My Groups", isEventsHome: false })
  })

  it("keeps Events and Classes for a login that also manages an event", async () => {
    counts(1, 0, 2)
    const p = await headerProps("EVENT_ORGANISER")
    expect(p.showEvents).toBe(true)
    expect(p.showClasses).toBe(true)
    expect(p.home).toMatchObject({ label: "My Events" })
  })

  it("counts only active classes, matching /my-classes", async () => {
    counts(0, 0, 2)
    await headerProps("EVENT_ORGANISER")
    expect(prisma.sundaySchoolRollMarker.count).toHaveBeenCalledWith({
      where: { userId: 7, class: { archivedAt: null } },
    })
  })

  it("never applies the groups-only rule to an editor", async () => {
    counts(0, 0, 2)
    const p = await headerProps("ADMIN")
    expect(p.showEvents).toBe(true)
    expect(p.showClasses).toBe(true)
  })
})
