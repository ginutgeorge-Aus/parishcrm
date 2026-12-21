import { GROUPS_HOME, isGroupsOnlyLogin, organiserHome } from "@/lib/organiserHome"
import { resolveFeatures } from "@/lib/features"

const home = (o: Record<string, boolean>) => organiserHome(resolveFeatures(o))

it("is My Events while Events is on", () => {
  expect(home({ events: true, sundaySchool: true })).toEqual({ href: "/my-events", label: "My Events", isEventsHome: true })
})

it("is My Classes while Events is off and Sunday School is on", () => {
  expect(home({ events: false, sundaySchool: true })).toEqual({ href: "/my-classes", label: "My Classes", isEventsHome: false })
})

it("stays My Events (the notice) while both are off", () => {
  expect(home({ events: false, sundaySchool: false })).toEqual({ href: "/my-events", label: "My Events", isEventsHome: true })
})

describe("isGroupsOnlyLogin", () => {
  it("is true when the login only leads groups", () => {
    expect(isGroupsOnlyLogin({ events: 0, classes: 0, groups: 2 })).toBe(true)
  })
  it("is false when it also manages an event or a class", () => {
    expect(isGroupsOnlyLogin({ events: 1, classes: 0, groups: 2 })).toBe(false)
    expect(isGroupsOnlyLogin({ events: 0, classes: 1, groups: 2 })).toBe(false)
  })
  it("is false with no group assignment at all", () => {
    expect(isGroupsOnlyLogin({ events: 0, classes: 0, groups: 0 })).toBe(false)
  })
  it("uses a neutral My Groups home", () => {
    expect(GROUPS_HOME).toEqual({ href: "/my-groups", label: "My Groups", isEventsHome: false })
  })
})
