/** @jest-environment node */
import VenueUsagePage from "../page"
import { auth } from "@/auth"
import { redirect } from "next/navigation"
import { readCalendarToken } from "@/lib/venueCalendarToken"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("REDIRECT")
  }),
}))
jest.mock("@/lib/venueUsageSettings", () => ({
  readVenueUsageSettings: jest.fn().mockResolvedValue({ enabled: true, venueName: "Example Hall" }),
}))
jest.mock("@/lib/venueCalendarToken", () => ({
  readCalendarToken: jest.fn(),
}))
jest.mock("@/lib/prisma", () => ({ prisma: { venueUsage: { findMany: jest.fn().mockResolvedValue([]) } } }))
jest.mock("@/components/venue-usage/VenueUsageClient", () => ({ VenueUsageClient: () => null }))

beforeEach(() => jest.clearAllMocks())

/** Render the page element and return the props it passes to the client component. */
async function clientProps(role: string) {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
  const el = await VenueUsagePage({ searchParams: Promise.resolve({}) })
  const client = (el.props.children as { props: Record<string, unknown> }[]).find((c) => c?.props && "calendarActive" in c.props)
  return client!.props
}

it("tells an editor a link is active (never the token), and reset only to an ADMIN", async () => {
  ;(readCalendarToken as jest.Mock).mockResolvedValue("digest")
  const pastor = await clientProps("PASTOR")
  expect(pastor.calendarActive).toBe(true)
  expect(JSON.stringify(pastor)).not.toContain("digest")
  expect(pastor.canResetCalendar).toBe(false)
  const admin = await clientProps("ADMIN")
  expect(admin.canResetCalendar).toBe(true)
})
it("reports inactive when no token exists", async () => {
  ;(readCalendarToken as jest.Mock).mockResolvedValue(null)
  expect((await clientProps("ADMIN")).calendarActive).toBe(false)
})
it("redirects a non-editor before reading the token", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "3", role: "VIEWER" } })
  await expect(VenueUsagePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT")
  expect(readCalendarToken).not.toHaveBeenCalled()
})
it("redirects an editor when venue bookings is disabled", async () => {
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValueOnce({ enabled: false, venueName: "" })
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  await expect(VenueUsagePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT")
  expect(redirect).toHaveBeenCalled()
  expect(readCalendarToken).not.toHaveBeenCalled()
})
it("shows 'asked on' only for confirmed requests; a claimed row stays venue-known (AUD-4-28)", async () => {
  const { prisma } = jest.requireMock("@/lib/prisma")
  const base = { startTime: "17:00", endTime: "20:00", status: "REQUESTED", purpose: null, notes: null, venueNotifiedAt: null }
  const asked = new Date("2026-10-20T01:00:00Z")
  ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce([
    { ...base, id: 1, date: new Date("2026-11-01T00:00:00Z"), bookingRequestedAt: asked, bookingClaimedAt: null },
    { ...base, id: 2, date: new Date("2026-11-08T00:00:00Z"), bookingRequestedAt: asked, bookingClaimedAt: new Date() },
    // Expired unconfirmed claim: the email never went, so the venue does not know and nothing is in progress (#1139).
    { ...base, id: 3, date: new Date("2026-11-15T00:00:00Z"), bookingRequestedAt: asked, bookingClaimedAt: asked },
  ])
  ;(readCalendarToken as jest.Mock).mockResolvedValue(null)
  const rows = (await clientProps("PASTOR")).rows as { id: number; bookingRequestedAt: string | null; venueKnows: boolean; bookingInProgress: boolean }[]
  expect(rows.map((r) => [r.id, r.bookingRequestedAt, r.venueKnows, r.bookingInProgress])).toEqual([[1, asked.toISOString(), true, false], [2, null, true, true], [3, null, false, false]])
  expect((prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].select).toMatchObject({ bookingClaimedAt: true })
  expect(JSON.stringify(rows)).not.toContain("bookingClaimedAt")
})
