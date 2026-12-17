import { UserRole } from "@/lib/generated/prisma/enums"
import { attentionItems, buildNavGroups } from "../sidebar/navData"
import { navFlagsFor } from "../navGates"

describe("Groups nav badge (pending leader add requests)", () => {
  it("shows the count on the Groups link and in the bell, linking to /groups", () => {
    const groups = buildNavGroups(navFlagsFor(UserRole.ADMIN, { groupRequestPending: 3 }))
    expect(attentionItems(groups)).toEqual([expect.objectContaining({ href: "/groups", label: "Groups", badge: 3 })])
  })

  it("has no badge when nothing is pending", () => {
    expect(attentionItems(buildNavGroups(navFlagsFor(UserRole.ADMIN)))).toEqual([])
  })
})
