import type { FeatureKey } from "@/lib/features"

/**
 * Where the organiser shell's home/brand link points. `isEventsHome` says
 * whether that is the /my-events page itself, so callers never re-compare paths.
 */
export type OrganiserHome = { href: string; label: string; isEventsHome: boolean }

/** The classes page as home: a TEACHER's only surface, or organisers with Events off. */
export const CLASSES_HOME: OrganiserHome = { href: "/my-classes", label: "My Classes", isEventsHome: false }

/** The groups page as home: a login whose only assignments are groups (audit AUD-9-12), so the title is neutral rather than "My Events". */
export const GROUPS_HOME: OrganiserHome = { href: "/my-groups", label: "My Groups", isEventsHome: false }

/**
 * True when an organiser login leads groups but manages no events and marks no
 * class rolls, so Events and Classes would be dead links for them.
 * @param assigned how many events, classes and groups the login is assigned to
 */
export function isGroupsOnlyLogin(assigned: Readonly<{ events: number; classes: number; groups: number }>): boolean {
  return assigned.groups > 0 && assigned.events === 0 && assigned.classes === 0
}

/**
 * The organiser's home for the current feature set: Events is the home, unless
 * it is off and Sunday School is on, when it is the classes page. The single
 * routing decision shared by the header and `eventsOffFallback`.
 * @param features enabled feature set
 */
export function organiserHome(features: ReadonlySet<FeatureKey>): OrganiserHome {
  return !features.has("events") && features.has("sundaySchool")
    ? CLASSES_HOME
    : { href: "/my-events", label: "My Events", isEventsHome: true }
}
