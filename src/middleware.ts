import NextAuth from "next-auth"
import { NextResponse } from "next/server"
import { authConfig } from "@/auth.config"
import { jwtCallback } from "@/lib/sessionJwt"
import { buildCsp, isPublicPath, SECURITY_HEADERS, EVENT_IMAGE_PATH } from "@/lib/csp"
import { isPublicToken } from "@/lib/publicToken"
import { loginRedirectPath } from "@/lib/safeNext"
import { PUBLIC_VENUE_CALENDAR } from "@/lib/csp"
import { rateKeyFromHeaders } from "@/lib/clientIp"
import { venueCalendarThrottle } from "@/lib/venueCalendarThrottle"
import { publicBodyTooLarge } from "@/lib/bodyLimit"
import { isHeadmasterAllowedPath, isOrganiserAllowedPath, isTeacherAllowedPath } from "@/lib/organiserAccess"
import { FEATURE_OFF_REWRITE_PATH, featureOffRedirect, isFeatureRouteOff } from "@/lib/featureRoutes"
import {
  getMaintenanceState,
  isMaintenanceBypassPath,
  renderMaintenanceHtml,
} from "@/lib/maintenance"

// Same jwtCallback as auth.ts, so this first checkpoint rejects logged-out, deactivated
// and role-changed sessions instead of trusting the cookie signature alone (AUD-1-06).
// A DB failure (pool exhausted, PG restart, deploy migration) must not make Auth.js delete the session
// cookie for every signed-in user: on an infrastructure error keep the token as-is. Page and action
// `auth()` still run the full callback and fail closed. Definite results (null) still revoke.
const middlewareJwt: typeof jwtCallback = async (params) => {
  try {
    return await jwtCallback(params)
  } catch (err) {
    console.error("[middleware] session validation failed, keeping token:", err instanceof Error ? err.message : String(err))
    return params.token
  }
}
const { auth } = NextAuth({ ...authConfig, callbacks: { ...authConfig.callbacks, jwt: middlewareJwt } })

/** True when the path is /venue/<segment> whose percent-decoded segment (what the page receives) is a well-formed calendar token. A malformed escape or token is not counted: the page 404s it before any lookup. */
function isVenueCalendarRequest(pathname: string): boolean {
  if (!/^\/venue\/[^/]+$/.test(pathname)) return false
  let segment: string
  try {
    segment = decodeURIComponent(pathname.slice("/venue/".length))
  } catch {
    return false
  }
  return PUBLIC_VENUE_CALENDAR.test(`/venue/${segment}`) && isPublicToken("venueCalendar", segment)
}

// Every response — allow, redirect, or block — carries the per-request CSP
// (nonce-scoped) and the static SECURITY_HEADERS. Centralised so each call
// site in the middleware is a one-liner instead of a repeated set+loop.
function withSecurityHeaders<T extends NextResponse>(res: T, csp: string): T {
  res.headers.set("Content-Security-Policy", csp)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v)
  return res
}

// Middleware now runs on every route (except static assets) so a per-request
// CSP nonce can be applied everywhere. Auth redirects, previously
// handled by the matcher excluding public routes, are done inline via
// isPublicPath.
type MiddlewareRequest = Parameters<Parameters<typeof auth>[0]>[0]

/**
 * The middleware body. Receives the request with `req.auth` already resolved (or null for a public path
 * that skipped the session lookup, see the default export).
 * @param req - Incoming request.
 * @returns The response to send (pass-through, redirect, 413 or 503).
 */
async function handle(req: MiddlewareRequest) {
  const { pathname } = req.nextUrl

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64")
  const csp = buildCsp(nonce, process.env.NODE_ENV === "development")

  // Site-wide maintenance gate (flipped by deploy.yml around a release). Read a
  // DB-backed flag (5s cache, fail-open) and short-circuit everyone — including
  // admins and /login — to a self-contained 503 page. Health + framework assets
  // bypass so the deploy health-gate and this page's own styling still load.
  if (!isMaintenanceBypassPath(pathname)) {
    const maint = await getMaintenanceState()
    if (maint.enabled) {
      return withSecurityHeaders(
        new NextResponse(renderMaintenanceHtml(maint, nonce), {
          status: 503,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Retry-After": "60",
          },
        }),
        csp,
      )
    }
  }

  // A percent-encoded calendar token reaches the page decoded, so it is public too.
  const isPublic = isPublicPath(pathname) || isVenueCalendarRequest(pathname)

  // Cap the body of every public (unauthenticated) POST before Next buffers it.
  // Public server actions share Next's global serverActions.bodySizeLimit (5mb,
  // sized for the admin image upload) with no per-action override, so this is
  // the per-path guard Next lacks — it rejects an oversized public-action body
  // pre-buffer, mirroring the route-handler exceedsBodyLimit checks.
  if (publicBodyTooLarge(req.method, isPublic, req)) {
    return withSecurityHeaders(new NextResponse("Payload too large", { status: 413 }), csp)
  }

  // #77: the public venue calendar is throttled per IP here (not in the page) so an over-limit
  // request is a real 429. Malformed tokens are not counted: the page 404s them before any lookup.
  // Every method counts (a POST reaches the page too), and the segment is decoded first so a percent-encoded
  // token, which the page receives decoded, cannot dodge the budget.
  if (isVenueCalendarRequest(pathname)) {
    const t = venueCalendarThrottle(rateKeyFromHeaders(req.headers))
    if (!t.ok) {
      return withSecurityHeaders(
        new NextResponse("Too many requests. Please try again in a minute.", { status: 429, headers: { "Retry-After": String(t.retryAfter) } }),
        csp,
      )
    }
  }

  // Match the original authorized() gate exactly: logged in === a user on the
  // session. req.auth can be a non-null object without a user. The 302 carries
  // the CSP header too — it executes no scripts, but keeping the policy on
  // every response closes the defense-in-depth gap.
  if (!req.auth?.user && !isPublic) {
    // Carry the requested path as ?next= so login returns the user there.
    return withSecurityHeaders(
      NextResponse.redirect(new URL(loginRedirectPath(pathname, req.nextUrl.search), req.nextUrl)),
      csp,
    )
  }

  // Event organisers are confined to /my-events (+ membership-gated export/print
  // + public/auth/asset paths). Any other path redirects to their home, so a
  // hand-typed /people or /accounting URL never renders.
  const role = req.auth?.user?.role
  if (role === "EVENT_ORGANISER" && !isOrganiserAllowedPath(pathname)) {
    return withSecurityHeaders(NextResponse.redirect(new URL("/my-events", req.nextUrl)), csp)
  }
  // Teachers are confined to /my-classes, headmasters to /sunday-school (+ own
  // account/help) — same idea: Sunday school only, never people or accounting.
  if (role === "TEACHER" && !isTeacherAllowedPath(pathname)) {
    return withSecurityHeaders(NextResponse.redirect(new URL("/my-classes", req.nextUrl)), csp)
  }
  if (role === "HEADMASTER" && !isHeadmasterAllowedPath(pathname)) {
    return withSecurityHeaders(NextResponse.redirect(new URL("/sunday-school", req.nextUrl)), csp)
  }

  // Set the nonce on the request headers so Next.js applies it to its own
  // bootstrap scripts, and the CSP on the response so the browser enforces it.
  const requestHeaders = new Headers(req.headers)
  requestHeaders.set("x-nonce", nonce)
  requestHeaders.set("Content-Security-Policy", csp)
  // Pathname only (no query string — matches the URL-redaction rule) so the
  // dashboard layout can record an aggregate route-view counter ( Phase 3).
  requestHeaders.set("x-pathname", req.nextUrl.pathname)

  // Feature toggles by route prefix, AFTER the auth + organiser checks (so an
  // anonymous caller never learns feature state; public paths have no auth step).
  // Page navigations only (GET/HEAD, not /api): layouts don't re-render on
  // client navigation within a segment, and Server Actions (POST) / API routes
  // keep their own guards and wording. Rewrites to a path with no route so the
  // normal 404 page renders, except paths with a fallback (`/my-events/*` →
  // `/my-events`), which redirect there instead. The rewrite forwards the same nonce/CSP request
  // headers as the normal path, or the 404 page's scripts would be CSP-blocked.
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    !pathname.startsWith("/api/") &&
    (await isFeatureRouteOff(pathname))
  ) {
    const fallback = featureOffRedirect(pathname)
    if (fallback) return withSecurityHeaders(NextResponse.redirect(new URL(fallback, req.nextUrl)), csp)
    return withSecurityHeaders(
      NextResponse.rewrite(new URL(FEATURE_OFF_REWRITE_PATH, req.nextUrl), { request: { headers: requestHeaders } }),
      csp,
    )
  }

  const res = withSecurityHeaders(NextResponse.next({ request: { headers: requestHeaders } }), csp)
  // The public event-image route is embedded cross-origin by the external
  // website calendar; the global CORP: same-origin would make the browser
  // block that <img> load. Relax it to cross-origin for this path only
  // (public, non-PII image bytes). Set AFTER the loop so it wins.
  if (EVENT_IMAGE_PATH.test(pathname)) {
    res.headers.set("Cross-Origin-Resource-Policy", "cross-origin")
  }
  return res
}

const authed = auth(handle)

/**
 * Entry point. Public paths (login, public event pages, public APIs) need no session, so they skip the
 * `jwtCallback` user lookup and the `lastActivity` slide entirely (#1099: it doubled auth DB load and kept
 * idle sessions alive on anonymous-style requests). Every other path goes through the full session check.
 * @param req - Incoming request.
 * @param ctx - Next event context, forwarded to the Auth.js wrapper.
 * @returns The middleware response.
 */
export default function middleware(req: MiddlewareRequest, ctx: Parameters<typeof authed>[1]) {
  if (isPublicPath(req.nextUrl.pathname) || isVenueCalendarRequest(req.nextUrl.pathname)) {
    ;(req as { auth: unknown }).auth = null
    return handle(req)
  }
  return authed(req, ctx)
}

export const config = {
  runtime: "nodejs",
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
}
