/** @jest-environment node */
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    venueUsage: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    venueUsageRequest: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
    user: { findUnique: jest.fn() },
  },
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/dbRateLimit", () => {
  const dbRateLimit = jest.fn(async () => true)
  // dbRateLimitCharge delegates to dbRateLimit so tests keep steering allow/deny through one mock.
  const dbRateLimitCharge = async (...a: unknown[]) => {
    const allowed = await (dbRateLimit as unknown as (...x: unknown[]) => Promise<boolean>)(...a)
    return { allowed, windowResetAt: allowed ? new Date(5000) : null }
  }
  return { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund: jest.fn(async () => {}), }
})
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("@/lib/email", () => ({ sendVenueUsageRequestEmail: jest.fn(), isAmbiguousDeliveryError: jest.fn(), EMAIL_NOT_CONFIGURED: "EMAIL_NOT_CONFIGURED" }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Example Church" })) }))
jest.mock("@/lib/venueUsageSettings", () => ({ readVenueUsageSettings: jest.fn() }))
jest.mock("@/lib/emailTemplateStore", () => ({ getEmailTemplate: jest.fn(async () => undefined) }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAudit, logAuditTx } from "@/lib/audit"
import { sendVenueUsageRequestEmail } from "@/lib/email"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import {
  getBookingRequestPreview, sendBookingRequest, approveVenueMonth, withdrawVenueApproval,
} from "@/lib/actions/venueBookings"

const asRole = (role: string | null) =>
  (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "7", role } } : null)

const settings = {
  enabled: true, venueName: "Example Hall", contactName: "Pat Example",
  contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "", bookingCcEmails: "sec@example.com",
}

const candidateRows = [
  { id: 1, date: new Date("2026-11-01T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED" },
  { id: 2, date: new Date("2026-11-08T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED" },
]
const bookedRows = [{ date: new Date("2026-11-15T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "CONFIRMED" }]

/** Queue the four findMany results used by the preview: candidates, asked, in progress, booked. */
function mockPreviewRows(): void {
  ;(prisma.venueUsage.findMany as jest.Mock)
    .mockResolvedValueOnce([
      { id: 1, date: new Date("2026-11-01T00:00:00Z"), startTime: "17:00", endTime: "20:00", purpose: null },
      { id: 2, date: new Date("2026-11-08T00:00:00Z"), startTime: "17:00", endTime: "20:00", purpose: "Service" },
    ])
    .mockResolvedValueOnce([{ id: 3, date: new Date("2026-10-25T00:00:00Z"), bookingRequestedAt: new Date("2026-10-20T00:00:00Z") }])
    .mockResolvedValueOnce([{ id: 4, date: new Date("2026-11-22T00:00:00Z") }])
    .mockResolvedValueOnce([{ date: new Date("2026-11-15T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "CONFIRMED" }])
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(jest.requireMock("@/lib/dbRateLimit").dbRateLimit as jest.Mock).mockResolvedValue(true)
  ;(jest.requireMock("@/lib/dbRateLimit").dbRateLimitRefund as jest.Mock).mockResolvedValue(undefined)
  jest.useFakeTimers().setSystemTime(new Date("2026-10-25T02:00:00Z"))
  const { assertNotDemo } = jest.requireMock("@/lib/demoMode")
  ;(assertNotDemo as jest.Mock).mockReturnValue(null)
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(prisma))
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue(settings)
  // The pre-send lease check: by default every claimed row still carries this run's claim id.
  ;(prisma.venueUsage.count as jest.Mock).mockImplementation(async ({ where }) => where.id.in.length)
  ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ name: "Sam Admin", email: "sam@example.com" })
  jest.requireMock("@/lib/churchSettings").getChurchSettings.mockResolvedValue({ name: "Example Church" })
  jest.requireMock("@/lib/emailTemplateStore").getEmailTemplate.mockResolvedValue(undefined)
})

afterEach(() => {
  jest.useRealTimers()
})

describe("getBookingRequestPreview", () => {
  it("gates role and feature", async () => {
    asRole("VIEWER")
    expect(await getBookingRequestPreview()).toEqual({ error: "Unauthorized" })
    asRole("PASTOR")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, enabled: false })
    expect(await getBookingRequestPreview()).toEqual({ error: "Venue usage is not enabled" })
  })

  it("rejects an oversized or malformed ids list before any query (#80)", async () => {
    asRole("PASTOR")
    expect(await getBookingRequestPreview(Array.from({ length: 201 }, (_, i) => i + 1))).toEqual({ error: "Invalid booking" })
    expect(await getBookingRequestPreview([1, -2])).toEqual({ error: "Invalid booking" })
    expect(await getBookingRequestPreview("7" as never)).toEqual({ error: "Invalid booking" })
    for (const bad of [null, false, 0, ""]) expect(await getBookingRequestPreview(bad as never)).toEqual({ error: "Invalid booking" })
    expect(prisma.venueUsage.findMany).not.toHaveBeenCalled()
  })

  it("ticks every candidate by default and lists asked + already-booked dates", async () => {
    asRole("PASTOR")
    mockPreviewRows()
    const p = await getBookingRequestPreview()
    if ("error" in p) throw new Error(p.error)
    expect(p.selectedIds).toEqual([1, 2])
    expect(p.asked).toEqual([{ id: 3, date: "2026-10-25", askedOn: "2026-10-20" }])
    expect(p.inProgress).toEqual([{ id: 4, date: "2026-11-22" }])
    expect(p.booked).toEqual(["Sunday, 15 November: 5:00 PM – 8:00 PM (3 hours)"])
    expect(p.text).toContain("Sunday, 1 November")
    expect(p.text).toContain("Sunday, 15 November")
    expect(p.to).toBe("venue@example.com")
  })

  it("builds the email for only the ticked ids and blocks when none are ticked", async () => {
    asRole("PASTOR")
    mockPreviewRows()
    const p = await getBookingRequestPreview([2])
    if ("error" in p) throw new Error(p.error)
    expect(p.selectedIds).toEqual([2])
    expect(p.text).not.toContain("Sunday, 1 November")
    mockPreviewRows()
    const none = await getBookingRequestPreview([])
    if ("error" in none) throw new Error(none.error)
    expect(none.blockedReason).toBe("Tick at least one date")
  })
})

describe("booking request candidates (#3360)", () => {
  it("only asks for REQUESTED rows dated today or later (Sydney)", async () => {
    asRole("PASTOR")
    mockPreviewRows()
    await getBookingRequestPreview()
    const where = (prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].where
    expect(where).toMatchObject({ status: "REQUESTED", date: { gte: new Date("2026-10-25T00:00:00Z") } })
    expect(where.OR).toEqual([{ bookingRequestedAt: null }, { bookingClaimedAt: { lt: new Date("2026-10-25T01:50:00Z") } }])
  })

  it("lists as asked only rows whose request was confirmed sent, not ones still claimed (AUD-4-28)", async () => {
    asRole("PASTOR")
    mockPreviewRows()
    await getBookingRequestPreview()
    const where = (prisma.venueUsage.findMany as jest.Mock).mock.calls[1][0].where
    expect(where).toMatchObject({ status: "REQUESTED", bookingRequestedAt: { not: null }, bookingClaimedAt: null })
  })
})

describe("in-flight booking claims", () => {
  it("lists rows claimed inside the lease as in progress, not as candidates or asked", async () => {
    asRole("PASTOR")
    mockPreviewRows()
    await getBookingRequestPreview()
    const where = (prisma.venueUsage.findMany as jest.Mock).mock.calls[2][0].where
    expect(where).toMatchObject({ status: "REQUESTED", bookingClaimedAt: { gte: new Date("2026-10-25T01:50:00Z") } })
  })
})

describe("sendBookingRequest", () => {
  it("gates role, demo, ids and venue contact", async () => {
    asRole("VIEWER")
    expect(await sendBookingRequest([1])).toEqual({ error: "Unauthorized" })
    asRole("PASTOR")
    expect(await sendBookingRequest([])).toEqual({ error: "Tick at least one date" })
    expect(await sendBookingRequest([0])).toEqual({ error: "Invalid booking" })
    expect(await sendBookingRequest("7" as never)).toEqual({ error: "Invalid booking" })
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, contactEmail: "" })
    expect(await sendBookingRequest([1])).toEqual({ error: "Set the venue contact email in Settings first" })
    const { assertNotDemo } = jest.requireMock("@/lib/demoMode")
    ;(assertNotDemo as jest.Mock).mockReturnValue({ error: "demo" })
    expect(await sendBookingRequest([1])).toEqual({ error: "demo" })
  })

  it("per-user throttle: refuses after the claim, releases it, sends nothing", async () => {
    asRole("PASTOR")
    const { dbRateLimit } = jest.requireMock("@/lib/dbRateLimit")
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("Too many venue emails") })
    expect(dbRateLimit).toHaveBeenCalledWith("venue-mail:7", 10, 10 * 60_000)
    const calls = (prisma.venueUsage.updateMany as jest.Mock).mock.calls.map((c) => c[0])
    expect(calls).toHaveLength(2) // claim, then release of our own claim
    expect(calls[1].data).toEqual({ bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })

  it("refunds the venue-mail slot when no send was attempted (claimed rows changed), not when the send itself fails", async () => {
    asRole("PASTOR")
    const { dbRateLimitRefund } = jest.requireMock("@/lib/dbRateLimit")
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce([])
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("Could not send") })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect(dbRateLimitRefund).toHaveBeenCalledWith("venue-mail:7", new Date(5000))
    ;(dbRateLimitRefund as jest.Mock).mockClear()
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp"))
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("Could not send") })
    expect(dbRateLimitRefund).not.toHaveBeenCalled()
  })

  it("refunds the venue-mail window when the send fails because no mail transport is configured", async () => {
    asRole("PASTOR")
    const { dbRateLimitRefund } = jest.requireMock("@/lib/dbRateLimit")
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("Email not configured: x"), { code: "EMAIL_NOT_CONFIGURED" }))
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("Could not send") })
    expect(dbRateLimitRefund).toHaveBeenCalledWith("venue-mail:7", new Date(5000))
  })

  it("does not charge the throttle when nothing is askable or the claim is lost", async () => {
    asRole("PASTOR")
    const { dbRateLimit } = jest.requireMock("@/lib/dbRateLimit")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce([])
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("already requested") })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await sendBookingRequest([1, 2])).toEqual({ error: expect.stringContaining("already requested") })
    expect(dbRateLimit).not.toHaveBeenCalled()
  })

  it("claims the rows, sends once with booking CCs, audits", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    const claim = (prisma.venueUsage.updateMany as jest.Mock).mock.calls[0][0]
    expect(claim.where).toMatchObject({ id: { in: [1, 2] }, status: "REQUESTED" })
    expect(claim.where.OR).toEqual([{ bookingRequestedAt: null }, { bookingClaimedAt: { lt: new Date("2026-10-25T01:50:00Z") } }])
    expect(claim.data.bookingRequestedAt).toBeInstanceOf(Date)
    expect(claim.data.bookingClaimedAt).toEqual(claim.data.bookingRequestedAt)
    expect(typeof claim.data.bookingClaimId).toBe("string")
    expect(sendVenueUsageRequestEmail).toHaveBeenCalledTimes(1)
    expect((sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0].cc).toBe("sec@example.com, sam@example.com")
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_BOOKING_REQUEST_SENT", "VenueUsage", undefined, { count: 2, ids: [1, 2] })
  })

  it("stamps venueNotifiedAt after a successful send, only where it is still null (never on claim)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    await sendBookingRequest([1, 2])
    const calls = (prisma.venueUsage.updateMany as jest.Mock).mock.calls.map((c) => c[0])
    expect(calls[0].data).not.toHaveProperty("venueNotifiedAt")
    const stamp = calls.find((c) => "venueNotifiedAt" in c.data)
    expect(stamp.where).toEqual({ id: { in: [1, 2] }, venueNotifiedAt: null })
    expect(stamp.data.venueNotifiedAt).toBeInstanceOf(Date)
    expect((sendVenueUsageRequestEmail as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan((prisma.venueUsage.updateMany as jest.Mock).mock.invocationCallOrder[calls.indexOf(stamp)])
  })

  it("clears the claim lease only after the send, keyed on its own claim id (AUD-4-28)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    await sendBookingRequest([1, 2])
    const calls = (prisma.venueUsage.updateMany as jest.Mock).mock.calls.map((c) => c[0])
    const confirm = calls.find((c, i) => i > 0 && "bookingClaimedAt" in c.data)
    expect(confirm).toEqual({ where: { id: { in: [1, 2] }, bookingClaimId: calls[0].data.bookingClaimId }, data: { bookingClaimedAt: null } })
    expect((sendVenueUsageRequestEmail as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan((prisma.venueUsage.updateMany as jest.Mock).mock.invocationCallOrder[calls.indexOf(confirm)])
  })

  it("keeps the claim lease (so it expires and the dates can be asked again) when the confirm write keeps failing", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock)
      .mockResolvedValueOnce({ count: 2 }).mockRejectedValueOnce(new Error("db")).mockRejectedValueOnce(new Error("db")).mockResolvedValue({ count: 2 })
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("claim not confirmed"), expect.any(Error))
    spy.mockRestore()
  })

  it("still reports success when the venueNotifiedAt stamp fails after a send", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValueOnce({ count: 2 }).mockRejectedValueOnce(new Error("db"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    spy.mockRestore()
  })

  it("retries the venueNotifiedAt stamp once before logging", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock)
      .mockResolvedValueOnce({ count: 2 }).mockRejectedValueOnce(new Error("db")).mockResolvedValueOnce({ count: 2 })
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    expect(prisma.venueUsage.updateMany).toHaveBeenCalledTimes(4) // claim, confirm (fails, retried), venueNotifiedAt
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("still reports success when the audit write fails after a send", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(logAudit as jest.Mock).mockRejectedValue(new Error("db"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    spy.mockRestore()
  })

  it("builds the email from the rows re-read after the claim, not the pre-claim read (OSS-318)", async () => {
    asRole("PASTOR")
    const edited = candidateRows.map((r, i) => (i === 0 ? { ...r, startTime: "09:15", endTime: "11:45" } : r))
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(edited).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    const reread = (prisma.venueUsage.findMany as jest.Mock).mock.calls[1][0]
    expect(reread.where).toMatchObject({ id: { in: [1, 2] }, bookingClaimId: (prisma.venueUsage.updateMany as jest.Mock).mock.calls[0][0].data.bookingClaimId })
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.text).toContain("9:15 AM")
    expect(mail.text).not.toContain("1 November: 5:00 PM")
  })

  it("sends nothing and releases only its own claim when the lease was lost before the send", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(1)
    expect(await sendBookingRequest([1, 2])).toEqual({ error: "Those dates were already requested. Refresh the page." })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    const countWhere = (prisma.venueUsage.count as jest.Mock).mock.calls[0][0].where
    expect(countWhere.bookingClaimedAt.gte).toEqual(new Date("2026-10-25T01:51:00Z"))
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_BOOKING_REQUEST_LEASE_LOST", "VenueUsage", undefined, expect.anything())
  })

  it("warns when the confirm write matches fewer rows than were claimed (lease lost mid-send)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 2 })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    expect(await sendBookingRequest([1, 2])).toEqual({ success: "Booking request sent for 2 dates" })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("lease lost"))
    warn.mockRestore()
  })

  it("releases the claim and sends nothing when a claimed row vanished before the re-read", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows.slice(0, 1)).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    expect(await sendBookingRequest([1, 2])).toEqual({ error: "Could not send the email. Check email settings and try again." })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect((prisma.venueUsage.updateMany as jest.Mock).mock.calls[1][0].data).toEqual({ bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null })
  })

  it("gives two requests claiming in the same millisecond different fence ids (#857)", async () => {
    asRole("PASTOR")
    jest.useFakeTimers().setSystemTime(new Date("2026-10-20T00:00:00Z"))
    try {
      for (let i = 0; i < 2; i++) {
        ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
      }
      ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
      await sendBookingRequest([1, 2])
      await sendBookingRequest([1, 2])
      const claims = (prisma.venueUsage.updateMany as jest.Mock).mock.calls.map((c) => c[0].data).filter((d) => "bookingClaimId" in d && d.bookingRequestedAt)
      expect(claims).toHaveLength(2)
      expect(claims[0].bookingRequestedAt.getTime()).toBe(claims[1].bookingRequestedAt.getTime())
      expect(claims[0].bookingClaimId).not.toBe(claims[1].bookingClaimId)
    } finally {
      jest.useRealTimers()
    }
  })

  it("sends nothing when another request already claimed the rows (double click)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await sendBookingRequest([1, 2])).toEqual({ error: "Those dates were already requested. Refresh the page." })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })

  it("releases the claim and reports an error when the send fails", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(candidateRows).mockResolvedValueOnce(bookedRows)
    ;(prisma.venueUsage.updateMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValue(new Error("smtp"))
    expect(await sendBookingRequest([1, 2])).toEqual({ error: "Could not send the email. Check email settings and try again." })
    const release = (prisma.venueUsage.updateMany as jest.Mock).mock.calls[1][0]
    expect(release.data).toEqual({ bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null })
    const datas = (prisma.venueUsage.updateMany as jest.Mock).mock.calls.map((c) => c[0].data)
    expect(datas.some((d) => "venueNotifiedAt" in d)).toBe(false)
    // Released by the unique claim id, never by timestamp (a same-millisecond claim of another request would match).
    expect(release.where).toEqual({ id: { in: [1, 2] }, bookingClaimId: (prisma.venueUsage.updateMany as jest.Mock).mock.calls[0][0].data.bookingClaimId })
    expect(release.where).not.toHaveProperty("bookingRequestedAt")
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_BOOKING_REQUEST_FAILED", "VenueUsage", undefined, { count: 2, ids: [1, 2] })
  })
})

describe("approveVenueMonth / withdrawVenueApproval", () => {
  const completeRows = ["04", "11", "18", "25"].map((d) => ({ date: new Date(`2026-10-${d}T00:00:00Z`), status: "CONFIRMED" }))

  it("only the current Sydney month can be approved", async () => {
    asRole("PASTOR")
    expect(await approveVenueMonth("2026-09")).toEqual({ error: "Only the current month can be approved" })
    expect(await approveVenueMonth("nope")).toEqual({ error: "Invalid month" })
  })

  it("refuses an incomplete month, a missing contact email and an already-sent month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(completeRows.slice(1))
    expect(await approveVenueMonth("2026-10")).toEqual({ error: "The month is not complete yet" })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(completeRows)
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue({ status: "SUCCESS" })
    expect(await approveVenueMonth("2026-10")).toEqual({ error: "The invoice request for this month was already sent" })
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, contactEmail: "" })
    expect(await approveVenueMonth("2026-10")).toEqual({ error: "Set the venue contact email in Settings first" })
    expect(prisma.venueUsageRequest.upsert).not.toHaveBeenCalled()
  })

  it("approval runs Serializable so a racing booking change cannot leave a stale approval (AUD-4-29)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(completeRows)
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue(null)
    await approveVenueMonth("2026-10")
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }))
  })

  it("records approver and time and audits in the same transaction", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(completeRows)
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await approveVenueMonth("2026-10")).toEqual({ success: "Approved: the invoice request will be sent on 1 November, 9:00 AM" })
    const call = (prisma.venueUsageRequest.upsert as jest.Mock).mock.calls[0][0]
    expect(call.update).toMatchObject({ approvedById: 7 })
    expect(call.update.approvedAt).toBeInstanceOf(Date)
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_MONTH_APPROVED", "VenueUsageRequest", undefined, { month: "2026-10" })
  })

  it("withdraw clears an unsent approval and audits; AUDITOR is refused", async () => {
    asRole("AUDITOR")
    expect(await withdrawVenueApproval("2026-10")).toEqual({ error: "Unauthorized" })
    asRole("PASTOR")
    ;(prisma.venueUsageRequest.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await withdrawVenueApproval("2026-10")).toEqual({ success: "Approval withdrawn" })
    expect((prisma.venueUsageRequest.updateMany as jest.Mock).mock.calls[0][0].data).toEqual({ approvedAt: null, approvedById: null })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_APPROVAL_WITHDRAWN", "VenueUsageRequest", undefined, { month: "2026-10" })
    ;(prisma.venueUsageRequest.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await withdrawVenueApproval("2026-10")).toEqual({ error: "There is no approval to withdraw" })
  })
})
