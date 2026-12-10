/** @jest-environment node */
// The middleware's NextAuth instance runs the shared jwtCallback, so a logged-out,
// deactivated or role-changed session is caught at the first checkpoint (AUD-1-06).
import { NextResponse } from "next/server"

// next-auth v5 is ESM-only. Stand in for the part of `auth(handler)` that matters
// here: decode the cookie (the test passes the token directly), run the configured
// jwt callback, null => signed out, else shape req.auth via the session callback.
jest.mock("next-auth", () => ({
  __esModule: true,
  default: (config: {
    callbacks?: {
      jwt?: (p: { token: Record<string, unknown> }) => Promise<Record<string, unknown> | null>
      session?: (p: { session: Record<string, unknown>; token: Record<string, unknown> }) => unknown
    }
  }) => ({
    auth:
      (handler: (req: unknown) => unknown) =>
      async (req: { token?: Record<string, unknown>; auth?: unknown }) => {
        let token = req.token ?? null
        if (token && config.callbacks?.jwt) token = await config.callbacks.jwt({ token })
        req.auth =
          token && config.callbacks?.session
            ? await config.callbacks.session({ session: { user: {} }, token })
            : null
        return handler(req)
      },
  }),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    appSetting: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}))
jest.mock("@/lib/maintenance", () => ({
  getMaintenanceState: jest.fn().mockResolvedValue({ enabled: false }),
  isMaintenanceBypassPath: jest.fn().mockReturnValue(false),
  renderMaintenanceHtml: jest.fn(),
}))
jest.mock("@/lib/featureRoutes", () => ({
  FEATURE_OFF_REWRITE_PATH: "/_feature-off",
  isFeatureRouteOff: jest.fn().mockResolvedValue(false),
  featureOffRedirect: jest.fn().mockReturnValue(null),
}))

import middleware from "@/middleware"
import { prisma } from "@/lib/prisma"

const run = middleware as unknown as (req: unknown) => Promise<NextResponse>
const req = (pathname: string, token: Record<string, unknown>) => ({
  method: "GET",
  nextUrl: new URL(`http://localhost${pathname}`),
  headers: new Headers(),
  token,
})
const location = (res: NextResponse) => res.headers.get("location")
const findUser = prisma.user.findUnique as jest.Mock

describe("middleware session revocation", () => {
  beforeEach(() => findUser.mockReset())

  it("redirects to /login when the token was issued before sessionsValidFrom (logout)", async () => {
    const loginAt = Date.now() - 60_000
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: null, sessionsValidFrom: new Date(loginAt + 1000) })
    const res = await run(req("/people", { id: "7", role: "ADMIN", loginAt, lastActivity: loginAt }))
    expect(location(res)).toBe("http://localhost/login?next=%2Fpeople")
  })

  it("redirects to /login when the user has been deactivated", async () => {
    const now = Date.now()
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: new Date(), sessionsValidFrom: null })
    const res = await run(req("/people", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(location(res)).toBe("http://localhost/login?next=%2Fpeople")
  })

  it("applies the current DB role, not the stale token role", async () => {
    const now = Date.now()
    findUser.mockResolvedValue({ role: "EVENT_ORGANISER", archivedAt: null, sessionsValidFrom: null })
    const res = await run(req("/people", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(location(res)).toBe("http://localhost/my-events")
  })

  it("keeps the session when the DB lookup throws (no cookie deletion on an outage)", async () => {
    const now = Date.now()
    findUser.mockRejectedValue(new Error("connection refused"))
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    const res = await run(req("/people", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(location(res)).toBeNull()
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("[middleware]"), "connection refused")
    errSpy.mockRestore()
  })

  it("lets a live session through", async () => {
    const now = Date.now()
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: null, sessionsValidFrom: new Date(now - 60_000) })
    const res = await run(req("/people", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(location(res)).toBeNull()
  })

  it("keeps a remembered session alive past the 4h non-remembered cap", async () => {
    const now = Date.now()
    const loginAt = now - 2 * 24 * 60 * 60 * 1000
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: null, sessionsValidFrom: null })
    const res = await run(req("/people", { id: "7", role: "ADMIN", remember: true, loginAt, lastActivity: now - 60_000 }))
    expect(location(res)).toBeNull()
  })

  it("AUD-1-08: a remembered session older than 30 days is signed out even if recently active", async () => {
    const now = Date.now()
    const loginAt = now - 31 * 24 * 60 * 60 * 1000
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: null, sessionsValidFrom: null })
    const res = await run(req("/people", { id: "7", role: "ADMIN", remember: true, loginAt, lastActivity: now - 60_000 }))
    expect(new URL(location(res)!, "http://localhost").pathname).toBe("/login")
  })

  it("#1099: a public path skips the user lookup entirely", async () => {
    const now = Date.now()
    const res = await run(req("/login", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(location(res)).toBeNull()
    expect(findUser).not.toHaveBeenCalled()
  })

  it("#1099: an authed app route still runs the user lookup", async () => {
    const now = Date.now()
    findUser.mockResolvedValue({ role: "ADMIN", archivedAt: null, sessionsValidFrom: null })
    await run(req("/people", { id: "7", role: "ADMIN", loginAt: now, lastActivity: now }))
    expect(findUser).toHaveBeenCalledTimes(1)
  })
})
