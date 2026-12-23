import { isPublicPath } from "@/lib/csp"

// The ONLY paths an EVENT_ORGANISER may reach. Everything else redirects to
// /my-events. /my-classes pages self-gate on roll-marker membership
// (canMarkRoll). The CSV-export API and the print page are allowed here because
// they self-gate on EventManager membership (canManageEvent) — middleware only
// needs to let the request through to that check.
export function isOrganiserAllowedPath(pathname: string): boolean {
  if (pathname === "/my-events" || pathname.startsWith("/my-events/")) return true
  if (pathname === "/my-classes" || pathname.startsWith("/my-classes/")) return true
  // /my-groups pages self-gate on GroupLeaderAccess (canManageGroupMembers).
  if (pathname === "/my-groups" || pathname.startsWith("/my-groups/")) return true
  // /my-roster pages self-gate on GroupLeaderAccess (roles of the groups they lead).
  if (pathname === "/my-roster" || pathname.startsWith("/my-roster/")) return true
  // /help is static guidance; the page shows organisers only their Check-in section.
  if (pathname === "/help" || pathname.startsWith("/help/")) return true
  if (isConfinedInfraPath(pathname)) return true

  // Membership-gated export + print entry points (self-gated downstream).
  if (pathname.startsWith("/api/events/") && pathname.endsWith("/export-csv")) return true
  if (/^\/api\/event-exports\/\d+\/csv$/.test(pathname)) return true
  if (pathname.startsWith("/events/") && pathname.endsWith("/registrations/print")) return true
  return false
}

/**
 * Paths every confined login (EVENT_ORGANISER, TEACHER, HEADMASTER) needs:
 * auth, framework assets, health, and public pages. Public paths skip the session
 * check in middleware (#1099), so a confined role never reaches this on one in
 * practice; the check stays as defense in depth.
 * @param pathname request pathname
 */
function isConfinedInfraPath(pathname: string): boolean {
  if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) return true
  if (pathname.startsWith("/_next")) return true
  if (pathname === "/api/health") return true
  return isPublicPath(pathname)
}

/**
 * The ONLY paths a TEACHER may reach: /my-classes (pages self-gate per class on
 * canMarkRoll) plus confined infra. No /my-events or /my-groups; everything else
 * redirects to /my-classes.
 * @param pathname request pathname
 */
export function isTeacherAllowedPath(pathname: string): boolean {
  for (const root of ["/my-classes", "/account", "/help"]) {
    if (pathname === root || pathname.startsWith(`${root}/`)) return true
  }
  return isConfinedInfraPath(pathname)
}

/**
 * The ONLY paths a HEADMASTER may reach: /sunday-school, their own /account
 * (password, 2FA, passkeys) and /help, plus the class report download
 * `/api/sunday-school/<id>/export` and roster CSV `/api/sunday-school/<id>/roster`
 * (the handlers still enforce auth, role and the feature flag) and confined infra. Everything else (people, accounting, every
 * other API) redirects to /sunday-school.
 * @param pathname request pathname
 */
export function isHeadmasterAllowedPath(pathname: string): boolean {
  if (/^\/api\/sunday-school\/\d+\/export$/.test(pathname)) return true
  for (const root of ["/sunday-school", "/account", "/help"]) {
    if (pathname === root || pathname.startsWith(`${root}/`)) return true
  }
  // Roster CSV export for a class (the handler re-checks role and feature).
  if (/^\/api\/sunday-school\/\d+\/roster$/.test(pathname)) return true
  return isConfinedInfraPath(pathname)
}
