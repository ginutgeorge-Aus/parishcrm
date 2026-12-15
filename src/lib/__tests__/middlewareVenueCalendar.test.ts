/** @jest-environment node */
// #77: the public venue calendar answers 429 (not a 200 page) once an IP is over its limit.
import { NextResponse } from "next/server"

jest.mock("next-auth", () => ({ __esModule: true, default: () => ({ auth: (handler: unknown) => handler }) }))
jest.mock("@/auth.config", () => ({ authConfig: {} }))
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
import { VENUE_CALENDAR_LIMIT } from "@/lib/venueCalendarThrottle"

const run = middleware as unknown as (req: unknown) => Promise<NextResponse>
const TOKEN = "T".repeat(32)
const req = (pathname: string, ip: string, method = "GET") => ({
  method,
  nextUrl: new URL(`http://localhost${pathname}`),
  headers: new Headers({ "x-forwarded-for": ip, "content-length": "0" }),
  auth: null,
})

it("returns 429 with Retry-After once the per-IP limit is spent, and still allows other IPs", async () => {
  for (let i = 0; i < VENUE_CALENDAR_LIMIT; i++) expect((await run(req(`/venue/${TOKEN}`, "7.7.7.7"))).status).toBe(200)
  const blocked = await run(req(`/venue/${TOKEN}`, "7.7.7.7"))
  expect(blocked.status).toBe(429)
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0)
  expect(blocked.headers.get("Content-Security-Policy")).toBeTruthy()
  expect((await run(req(`/venue/${TOKEN}`, "8.8.8.8"))).status).toBe(200)
})

it("counts non-GET methods and percent-encoded tokens against the same per-IP budget", async () => {
  const encoded = `/venue/%54${"T".repeat(31)}`
  for (let i = 0; i < VENUE_CALENDAR_LIMIT; i++) {
    const res = await run(req(i % 2 ? encoded : `/venue/${TOKEN}`, "5.5.5.5", i % 3 ? "POST" : "GET"))
    expect(res.status).not.toBe(429)
  }
  expect((await run(req(`/venue/${TOKEN}`, "5.5.5.5", "POST"))).status).toBe(429)
  expect((await run(req(encoded, "5.5.5.5"))).status).toBe(429)
})

it("serves a percent-encoded calendar token to an anonymous visitor (public, not a login redirect)", async () => {
  expect((await run(req(`/venue/%54${"T".repeat(31)}`, "3.3.3.3"))).status).toBe(200)
})

it("does not count a malformed escape or wrong-length token", async () => {
  for (let i = 0; i < VENUE_CALENDAR_LIMIT + 5; i++) {
    expect((await run(req("/venue/%E0%A4%A", "4.4.4.4"))).status).not.toBe(429)
    expect((await run(req("/venue/short", "4.4.4.4"))).status).not.toBe(429)
  }
})

it("does not throttle other public paths", async () => {
  for (let i = 0; i < VENUE_CALENDAR_LIMIT + 5; i++) expect((await run(req("/login", "6.6.6.6"))).status).toBe(200)
})
