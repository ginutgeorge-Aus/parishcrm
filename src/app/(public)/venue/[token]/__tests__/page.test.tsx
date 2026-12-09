/** @jest-environment node */
import VenueCalendarPage, { metadata } from "../page"
import { prisma } from "@/lib/prisma"
import { rateLimit } from "@/lib/rateLimit"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { notFound } from "next/navigation"
import { readCalendarToken } from "@/lib/venueCalendarToken"
import { hashToken } from "@/lib/tokenHash"

jest.mock("next/navigation", () => ({ notFound: jest.fn() }))
jest.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "9.9.9.9" }),
}))
jest.mock("@/lib/prisma", () => ({ prisma: { venueUsage: { findMany: jest.fn() } } }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn() }))
jest.mock("@/lib/venueUsageSettings", () => ({ readVenueUsageSettings: jest.fn() }))
jest.mock("@/lib/venueCalendarToken", () => ({
  ...jest.requireActual("@/lib/venueCalendarToken"),
  readCalendarToken: jest.fn(),
}))
jest.mock("@/lib/dates", () => ({ ...jest.requireActual("@/lib/dates"), sydneyTodayYMD: () => "2026-10-25" }))
jest.mock("@/components/venue-usage/VenueCalendarView", () => ({ VenueCalendarView: () => null }))

/** Valid-shape (32 base64url) tokens: a malformed token 404s before any lookup. */
const GOOD = "G".repeat(32)
const NEW = "N".repeat(32)

/** Props passed to the (stubbed) view by the rendered page element. */
const propsOf = (el: unknown) => (el as { props: { month: string; venueName: string; entries: { date: string }[] } }).props

/** Render the page with a token and optional month. */
const run = async (token: string, month?: string) =>
  VenueCalendarPage({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ month }) })

beforeEach(() => {
  jest.resetAllMocks()
  ;(notFound as unknown as jest.Mock).mockImplementation(() => {
    throw new Error("NEXT_NOT_FOUND")
  })
  ;(rateLimit as jest.Mock).mockReturnValue(true)
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ enabled: true, venueName: "Example Hall" })
  ;(readCalendarToken as jest.Mock).mockResolvedValue(hashToken(GOOD))
  ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
})

it("is not indexable and sends no referrer", () => {
  expect(metadata.robots).toEqual({ index: false, follow: false })
  expect(metadata.referrer).toBe("no-referrer")
})
it("404s an unknown token without touching the database", async () => {
  await expect(run("B".repeat(32))).rejects.toThrow("NEXT_NOT_FOUND")
  expect(prisma.venueUsage.findMany).not.toHaveBeenCalled()
})
it("404s a malformed token before the throttle, settings read or any DB query", async () => {
  for (const bad of ["bad-token", "", "A".repeat(31), "A".repeat(33), "../etc", "A".repeat(31) + "+"]) {
    await expect(run(bad)).rejects.toThrow("NEXT_NOT_FOUND")
  }
  expect(rateLimit).not.toHaveBeenCalled()
  expect(readVenueUsageSettings).not.toHaveBeenCalled()
  expect(readCalendarToken).not.toHaveBeenCalled()
  expect(prisma.venueUsage.findMany).not.toHaveBeenCalled()
})
it("404s when the feature is off or no token is set (indistinguishable)", async () => {
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ enabled: false, venueName: "X" })
  await expect(run(GOOD)).rejects.toThrow("NEXT_NOT_FOUND")
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ enabled: true, venueName: "X" })
  ;(readCalendarToken as jest.Mock).mockResolvedValue(null)
  await expect(run(GOOD)).rejects.toThrow("NEXT_NOT_FOUND")
})
it("a reset token invalidates the old link", async () => {
  ;(readCalendarToken as jest.Mock).mockResolvedValue(hashToken(NEW))
  await expect(run(GOOD)).rejects.toThrow("NEXT_NOT_FOUND")
  expect(propsOf(await run(NEW))).toMatchObject({ month: "2026-10", venueName: "Example Hall" })
})
it("queries only public fields and never notes", async () => {
  await run(GOOD, "2026-11")
  const arg = (prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0]
  expect(Object.keys(arg.select).sort()).toEqual(["date", "endTime", "id", "purpose", "startTime", "status"])
  expect(arg.where.status).toEqual({ in: ["REQUESTED", "CONFIRMED"] })
  expect(arg.take).toBe(200)
  expect(JSON.stringify(arg)).not.toContain("notes")
})
it("clamps the month and maps dates to YYYY-MM-DD", async () => {
  ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([
    { id: 1, date: new Date("2026-11-01T00:00:00Z"), startTime: "17:00", endTime: "20:00", purpose: "Service", status: "CONFIRMED" },
  ])
  const el = await run(GOOD, "2019-01")
  expect(propsOf(el).month).toBe("2025-10")
  const el2 = await run(GOOD, "2026-11")
  expect(propsOf(el2).entries[0].date).toBe("2026-11-01")
})
it("rate-limits by IP before any lookup", async () => {
  ;(rateLimit as jest.Mock).mockReturnValue(false)
  const el = await run(GOOD)
  expect(rateLimit).toHaveBeenCalledWith("venueCal:9.9.9.9", 60, 60_000)
  expect(readCalendarToken).not.toHaveBeenCalled()
  expect(JSON.stringify(el)).toContain("Too many requests")
})
