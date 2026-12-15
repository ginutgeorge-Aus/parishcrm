/** @jest-environment node */
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({ prisma: { appSetting: { upsert: jest.fn() }, $queryRaw: jest.fn() } }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn(async () => {}) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("@/lib/venueUsageSettings", () => ({ readVenueUsageSettings: jest.fn() }))
jest.mock("@/lib/venueCalendarToken", () => ({
  mintCalendarToken: () => "NEWTOKEN",
  calendarUrl: (t: string) => "https://app.example.com/venue/" + t,
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { assertNotDemo } from "@/lib/demoMode"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import { resetVenueCalendarLink } from "@/lib/actions/venueCalendar"

const asRole = (role: string | null) =>
  (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "7", role } } : null)

// Actions write the mutation + audit row in one transaction; the mock tx is the client itself.
;(prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))

beforeEach(() => {
  jest.clearAllMocks()
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ enabled: true })
  ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ value: "true" }])
})

it("is ADMIN only", async () => {
  for (const role of ["PASTOR", "OFFICE_ADMIN", "VIEWER", null]) {
    asRole(role); expect(await resetVenueCalendarLink()).toEqual({ error: "Unauthorized" })
  }
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
})
it("is blocked in demo mode and when the feature is off", async () => {
  asRole("ADMIN"); (assertNotDemo as jest.Mock).mockReturnValueOnce({ error: "Not available in demo mode" })
  expect(await resetVenueCalendarLink()).toEqual({ error: "Not available in demo mode" })
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ enabled: false })
  expect(await resetVenueCalendarLink()).toEqual({ error: "Venue usage is not enabled" })
})
// sha256("NEWTOKEN"): only the digest is stored; the raw token is returned once in the URL.
const HASHED = "c213e712ecdeaf7e51288b47432e9732b6935bc4d4e988da60231790bc9a855f"
it("stores only a digest of a fresh token, audits without the token, returns the URL", async () => {
  asRole("ADMIN")
  expect(await resetVenueCalendarLink()).toEqual({ success: "Calendar link reset", url: "https://app.example.com/venue/NEWTOKEN" })
  expect(prisma.appSetting.upsert).toHaveBeenCalledWith({
    where: { key: "venueUsage.calendarToken" },
    create: { key: "venueUsage.calendarToken", value: HASHED },
    update: { value: HASHED },
  })
  expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_CALENDAR_LINK_RESET", "AppSetting", undefined, {})
  expect(JSON.stringify((logAuditTx as jest.Mock).mock.calls)).not.toContain("NEWTOKEN")
})

it("returns the audit error (no URL) when the audit write fails", async () => {
  asRole("ADMIN")
  ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db"))
  expect(await resetVenueCalendarLink()).toEqual({ error: expect.stringContaining("audit log") })
})

it("refuses and writes nothing when venue usage is disabled between the early check and the locked re-check", async () => {
  asRole("ADMIN")
  ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ value: "false" }])
  expect(await resetVenueCalendarLink()).toEqual({ error: "Venue usage is not enabled" })
  expect(prisma.$queryRaw).toHaveBeenCalledTimes(1)
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
  expect(logAuditTx).not.toHaveBeenCalled()
})
it("refuses when the enabled row is missing", async () => {
  asRole("ADMIN")
  ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
  expect(await resetVenueCalendarLink()).toEqual({ error: "Venue usage is not enabled" })
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
})
