/** @jest-environment node */
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    venueUsage: { count: jest.fn(), create: jest.fn(), createMany: jest.fn(), update: jest.fn(), updateMany: jest.fn(), delete: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    venueUsageRequest: { findUnique: jest.fn(), findMany: jest.fn(), upsert: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    emailTemplate: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    appSetting: { upsert: jest.fn(), deleteMany: jest.fn(), findUnique: jest.fn() },
    $queryRaw: jest.fn(),
  },
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn(), logAuditManyTx: jest.fn() }))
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
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("@/lib/email", () => ({ sendVenueUsageRequestEmail: jest.fn(), isAmbiguousDeliveryError: jest.fn(), EMAIL_NOT_CONFIGURED: "EMAIL_NOT_CONFIGURED" }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Example Church" })) }))
jest.mock("@/lib/venueUsageSettings", () => ({ readVenueUsageSettings: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAudit, logAuditTx, logAuditManyTx } from "@/lib/audit"
import { encrypt } from "@/lib/crypto"
import { sendVenueUsageRequestEmail } from "@/lib/email"
import { assertNotDemo } from "@/lib/demoMode"
import { readVenueUsageSettings } from "@/lib/venueUsageSettings"
import {
  createVenueUsage, updateVenueUsage, deleteVenueUsage, sendVenueUsageRequest,
  getVenueRequestPreview, updateVenueUsageSettings, addAllSundays, setVenueUsageStatus,
} from "@/lib/actions/venueUsage"
import { MAX_CC_ADDRESSES } from "@/lib/venueUsage"
import { VENUE_SENDING_WARNING_TTL_MS } from "@/lib/venueApproval"
import { INVOICE_ROWS_CHANGED_ERROR, INVOICE_SEND_BUSY_ERROR } from "@/lib/venueInvoice"
import { revalidatePath } from "next/cache"

const asRole = (role: string | null) =>
  (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "7", role } } : null)

const settings = {
  enabled: true, venueName: "Example Hall", contactName: "Pat Example",
  contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "", bookingCcEmails: "",
}

const validInput = {
  date: "2026-09-06", startTime: "17:00", endTime: "20:30", status: "CONFIRMED" as const,
  purpose: "Sunday service", notes: "",
}

/** The aggregate the send claim and post-send re-check read for a version of the month's CONFIRMED rows. */
const versionAt = (iso: string) => ({ _count: { _all: 1 }, _max: { updatedAt: new Date(iso) } })
const EDITED = "2026-09-01T00:00:00Z"

const confirmedRows = [
  { date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED", updatedAt: new Date("2026-08-01T00:00:00Z") },
]

beforeEach(() => {
  jest.resetAllMocks()
  ;(jest.requireMock("@/lib/dbRateLimit").dbRateLimit as jest.Mock).mockResolvedValue(true)
  ;(assertNotDemo as jest.Mock).mockReturnValue(null)
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => (Array.isArray(cb) ? Promise.all(cb) : cb(prisma)))
  ;(prisma.venueUsageRequest.findMany as jest.Mock).mockResolvedValue([])
  ;(encrypt as jest.Mock).mockImplementation((v: string) => `enc:${v}`)
  ;(readVenueUsageSettings as jest.Mock).mockResolvedValue(settings)
  ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
  ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ name: "Sam Admin", email: "sam@example.com" })
  ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(confirmedRows)
  ;(prisma.venueUsage.aggregate as jest.Mock).mockResolvedValue({ _count: { _all: 1 }, _max: { updatedAt: confirmedRows[0].updatedAt } })
  ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.venueUsage.create as jest.Mock).mockResolvedValue({ id: 5 })
  ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue({ id: 5, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "REQUESTED", venueNotifiedAt: null, bookingRequestedAt: null })
  const getCS = jest.requireMock("@/lib/churchSettings").getChurchSettings as jest.Mock
  getCS.mockResolvedValue({ name: "Example Church" })
})

type FindManyArgs = { where: Record<string, unknown>; select?: Record<string, unknown> }
/** Whether a venueUsageRequest.findMany call is the sent/in-flight month lookup (not the approval clear). */
const isSentLookup = (a: FindManyArgs) => !!a.select && "sendingAt" in a.select
/** Matches any sent/in-flight month lookup. */
const SENT_LOOKUP_ANY = expect.objectContaining({ select: expect.objectContaining({ sendingAt: true }) })
/**
 * The exact sent/in-flight lookup for these months.
 * @param months "YYYY-MM" values looked up
 */
const sentLookup = (months: string[]) => ({
  where: { month: { in: months }, OR: [{ status: "SUCCESS" }, { sentUnrecordedAt: { not: null } }, { sendingAt: { gte: expect.any(Date) } }] },
  select: { month: true, status: true, sendingAt: true, sentUnrecordedAt: true },
})

/** Make the sent-month lookup return these months as sent (SUCCESS); the approval-clear findMany still gets []. */
function sentMonths(...months: string[]) {
  ;(prisma.venueUsageRequest.findMany as jest.Mock).mockImplementation(async (a: FindManyArgs) =>
    isSentLookup(a) ? months.map((month, i) => ({ id: i + 1, month, status: "SUCCESS", sendingAt: null, sentUnrecordedAt: null })) : [])
}

/** Make the sent-month lookup return these months as being sent right now (in flight, not yet recorded). */
function sendingMonths(...months: string[]) {
  ;(prisma.venueUsageRequest.findMany as jest.Mock).mockImplementation(async (a: FindManyArgs) =>
    isSentLookup(a) ? months.map((month, i) => ({ id: i + 1, month, status: null, sendingAt: new Date(), sentUnrecordedAt: null })) : [])
}

describe("usage row CRUD", () => {
  it.each(["VIEWER", "AUDITOR", "EVENT_ORGANISER", null])("create rejects role %s", async (role) => {
    asRole(role)
    expect(await createVenueUsage(validInput)).toEqual({ error: "Unauthorized" })
    expect(prisma.venueUsage.create).not.toHaveBeenCalled()
  })

  it("create stores a UTC-midnight date, status and creator, and audits", async () => {
    asRole("OFFICE_ADMIN")
    const r = await createVenueUsage(validInput)
    expect(r).toEqual({ success: "Booking added" })
    const data = (prisma.venueUsage.create as jest.Mock).mock.calls[0][0].data
    expect(data.date.toISOString()).toBe("2026-09-06T00:00:00.000Z")
    expect(data).toMatchObject({ startTime: "17:00", endTime: "20:30", status: "CONFIRMED", purpose: "Sunday service", notes: null, createdById: 7 })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_CREATED", "VenueUsage", 5, expect.any(Object))
  })

  it("create refuses when the feature is off", async () => {
    asRole("ADMIN")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, enabled: false })
    expect(await createVenueUsage(validInput)).toHaveProperty("error")
    expect(prisma.venueUsage.create).not.toHaveBeenCalled()
  })

  it.each([
    [{ startTime: "20:00", endTime: "17:00" }],
    [{ startTime: "17:00", endTime: "17:00" }],
    [{ startTime: "25:00" }],
    [{ date: "2026-02-30" }],
    [{ status: "BOGUS" }],
    [{ notes: "x".repeat(501) }],
  ])("create rejects invalid input %j", async (patch) => {
    asRole("ADMIN")
    const r = await createVenueUsage({ ...validInput, ...patch } as never)
    expect(r).toHaveProperty("error")
    expect(prisma.venueUsage.create).not.toHaveBeenCalled()
  })

  it("update gates role, checks existence, updates and audits", async () => {
    asRole("VIEWER")
    expect(await updateVenueUsage(5, validInput)).toEqual({ error: "Unauthorized" })

    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(null)
    expect(await updateVenueUsage(5, validInput)).toEqual({ error: "Booking not found" })
    expect(prisma.venueUsage.update).not.toHaveBeenCalled()

    expect(await updateVenueUsage(5, { ...validInput, status: "CANCELLED" })).toEqual({ success: "Booking updated" })
    expect((prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data.status).toBe("CANCELLED")
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_UPDATED", "VenueUsage", 5, expect.any(Object))
  })

  it("writes a timing change conditionally and refuses when a booking request claimed the row meanwhile (OSS-318)", async () => {
    asRole("PASTOR")
    const unclaimed = { id: 5, date: new Date("2099-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "REQUESTED", venueNotifiedAt: null, bookingRequestedAt: null }
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(unclaimed)
    expect(await updateVenueUsage(5, { ...validInput, date: "2099-09-06", startTime: "18:00", endTime: "21:00", status: "REQUESTED" })).toEqual({ success: "Booking updated" })
    expect((prisma.venueUsage.update as jest.Mock).mock.calls[0][0].where).toEqual({ id: 5, bookingRequestedAt: null, venueNotifiedAt: null })

    ;(prisma.venueUsage.update as jest.Mock).mockClear()
    ;(logAuditTx as jest.Mock).mockClear()
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(unclaimed).mockResolvedValueOnce({ id: 5 })
    ;(prisma.venueUsage.update as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "P2025" }))
    const r = await updateVenueUsage(5, { ...validInput, date: "2099-09-06", startTime: "18:00", endTime: "21:00", status: "REQUESTED" })
    expect(r).toEqual({ error: expect.stringContaining("booking request for this date was just sent") })

    // Row deleted between the read and the update: say so, not "claimed".
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(unclaimed).mockResolvedValueOnce(null)
    ;(prisma.venueUsage.update as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "P2025" }))
    expect(await updateVenueUsage(5, { ...validInput, date: "2099-09-06", startTime: "18:00", endTime: "21:00", status: "REQUESTED" })).toEqual({ error: "Booking not found" })
    expect(logAuditTx).not.toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_UPDATED", "VenueUsage", 5, expect.anything())
  })

  it("a P2034 retry that finds the row claimed meanwhile returns the claimed message, not the generic lock (#857)", async () => {
    asRole("PASTOR")
    const unclaimed = { id: 5, date: new Date("2099-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "REQUESTED", venueNotifiedAt: null, bookingRequestedAt: null }
    const claimed = { ...unclaimed, bookingRequestedAt: new Date() }
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(unclaimed).mockResolvedValueOnce(claimed)
    ;(prisma.venueUsage.update as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
    const r = await updateVenueUsage(5, { ...validInput, date: "2099-09-06", startTime: "18:00", endTime: "21:00", status: "REQUESTED" })
    expect(r).toEqual({ error: expect.stringContaining("booking request for this date was just sent") })
  })

  it("does not add the unclaimed guard to a status-only change", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ id: 5, date: new Date("2099-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "REQUESTED", venueNotifiedAt: null, bookingRequestedAt: null })
    await updateVenueUsage(5, { ...validInput, date: "2099-09-06", startTime: "17:00", endTime: "20:30", status: "CONFIRMED" })
    expect((prisma.venueUsage.update as jest.Mock).mock.calls[0][0].where).toEqual({ id: 5 })
  })

  describe("date and times lock once the venue knows the row", () => {
    const base = { id: 5, date: new Date("2099-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "REQUESTED" }
    const fut = { ...validInput, date: "2099-09-06" }
    const LOCK = "The venue has already been asked about this date. To change it, cancel it (emailing the venue) and add a new booking."
    const knows = [
      ["venueNotifiedAt", { venueNotifiedAt: new Date(), bookingRequestedAt: null }],
      ["bookingRequestedAt", { venueNotifiedAt: null, bookingRequestedAt: new Date() }],
    ] as const
    it.each(knows)("refuses a date, start or end change when %s is set", async (_n, stamps) => {
      asRole("PASTOR")
      for (const patch of [{ date: "2099-09-13" }, { startTime: "18:00" }, { endTime: "21:00" }]) {
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, ...stamps })
        expect(await updateVenueUsage(5, { ...fut, status: "REQUESTED", ...patch })).toEqual({ error: LOCK })
      }
      expect(prisma.venueUsage.update).not.toHaveBeenCalled()
    })
    it.each(knows)("still allows status, purpose and notes edits when %s is set", async (_n, stamps) => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, ...stamps })
      expect(await updateVenueUsage(5, { ...fut, status: "CONFIRMED", purpose: "P", notes: "N" })).toEqual({ success: "Booking updated" })
    })
    it.each(knows)("refuses cancelling from the edit form when %s is set (the list offers the venue email)", async (_n, stamps) => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, ...stamps })
      expect(await updateVenueUsage(5, { ...fut, status: "CANCELLED" })).toEqual({
        error: "The venue has already been asked about this date. Cancel it from the bookings list so you can email the venue.",
      })
      expect(prisma.venueUsage.update).not.toHaveBeenCalled()
    })
    it("still allows editing notes on an already-cancelled row the venue knows", async () => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, status: "CANCELLED", venueNotifiedAt: new Date(), bookingRequestedAt: null })
      expect(await updateVenueUsage(5, { ...fut, status: "CANCELLED", notes: "N" })).toEqual({ success: "Booking updated" })
    })
    it("allows a date change on a row the venue does not know", async () => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, venueNotifiedAt: null, bookingRequestedAt: null })
      expect(await updateVenueUsage(5, { ...fut, status: "REQUESTED", date: "2099-09-13" })).toEqual({ success: "Booking updated" })
    })

    describe("once the booking date has passed", () => {
      const past = { ...base, date: new Date("2020-09-06T00:00:00Z") }
      const pastIn = { ...validInput, date: "2020-09-06", status: "REQUESTED" as const }
      it.each(knows)("allows a times-only change and keeps bookingRequestedAt when %s is set", async (_n, stamps) => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...past, ...stamps })
        expect(await updateVenueUsage(5, { ...pastIn, startTime: "17:30", endTime: "21:00" })).toEqual({ success: "Booking updated" })
        const data = (prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data
        expect(data).toMatchObject({ startTime: "17:30", endTime: "21:00" })
        expect(data).not.toHaveProperty("bookingRequestedAt")
        expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_UPDATED", "VenueUsage", 5,
          expect.objectContaining({ startTime: "17:30", endTime: "21:00" }))
      })
      it("keeps bookingRequestedAt when hours and status change together on a past known row", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...past, venueNotifiedAt: null, bookingRequestedAt: new Date() })
        await updateVenueUsage(5, { ...pastIn, status: "CONFIRMED", endTime: "21:00" })
        expect((prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data).not.toHaveProperty("bookingRequestedAt")
      })
      it("records the previous hours in the audit log for a row the venue was never asked about", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...past, venueNotifiedAt: null, bookingRequestedAt: null })
        await updateVenueUsage(5, { ...pastIn, startTime: "17:30", endTime: "21:00" })
        expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_UPDATED", "VenueUsage", 5,
          expect.objectContaining({ oldStartTime: past.startTime, oldEndTime: past.endTime, startTime: "17:30", endTime: "21:00" }))
      })
      it("records the previous hours in the audit log", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...past, venueNotifiedAt: new Date(), bookingRequestedAt: null })
        await updateVenueUsage(5, { ...pastIn, startTime: "17:30", endTime: "21:00" })
        expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_UPDATED", "VenueUsage", 5,
          expect.objectContaining({ oldStartTime: past.startTime, oldEndTime: past.endTime, startTime: "17:30", endTime: "21:00" }))
      })
      it.each(knows)("still refuses a date change when %s is set", async (_n, stamps) => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...past, ...stamps })
        expect(await updateVenueUsage(5, { ...pastIn, date: "2020-09-13", endTime: "21:00" })).toEqual({ error: LOCK })
        expect(prisma.venueUsage.update).not.toHaveBeenCalled()
      })
      /** A past, venue-known, CONFIRMED row: the kind an already-sent invoice has counted. */
      const pastConfirmed = { ...past, status: "CONFIRMED", venueNotifiedAt: new Date(), bookingRequestedAt: null }
      const confirmedIn = { ...pastIn, status: "CONFIRMED" as const }
      it("succeeds with a warning when the month's invoice request was already sent", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(pastConfirmed)
        sentMonths("2020-09")
        const r = await updateVenueUsage(5, { ...confirmedIn, endTime: "21:00" })
        expect(r).toEqual({ success: "Booking updated", warning: expect.stringContaining("September 2020 was already sent") })
        expect(prisma.venueUsageRequest.findMany).toHaveBeenCalledWith(sentLookup(["2020-09"]))
        expect(prisma.venueUsage.update).toHaveBeenCalled()
      })
      it("looks the request up inside the transaction, before it commits", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(pastConfirmed)
        const order: string[] = []
        ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => { const r = await cb(prisma); order.push("commit"); return r })
        ;(prisma.venueUsageRequest.findMany as jest.Mock).mockImplementation(async (a: FindManyArgs) => {
          if (!isSentLookup(a)) return []
          order.push("lookup")
          return [{ id: 1, month: "2020-09", status: "SUCCESS", sendingAt: null }]
        })
        await updateVenueUsage(5, { ...confirmedIn, endTime: "21:00" })
        expect(order).toEqual(["lookup", "commit"])
      })
      it("warns for a past CONFIRMED row the venue does not know, in a sent month", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...pastConfirmed, venueNotifiedAt: null, bookingRequestedAt: null })
        sentMonths("2020-09")
        expect(await updateVenueUsage(5, { ...confirmedIn, endTime: "21:00" })).toEqual({ success: "Booking updated", warning: expect.any(String) })
      })
      it("does not warn when the sent-month lookup is for a month the row never invoiced (REQUESTED to REQUESTED)", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...pastConfirmed, status: "REQUESTED" })
        expect(await updateVenueUsage(5, { ...pastIn, endTime: "21:00" })).toEqual({ success: "Booking updated" })
        expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
      })
      it("warns on a status-only change of a past known row in a sent month", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...pastConfirmed, status: "REQUESTED" })
        sentMonths("2020-09")
        expect(await updateVenueUsage(5, confirmedIn)).toEqual({ success: "Booking updated", warning: expect.any(String) })
      })
      it("gives no warning for a cancelled row in a sent month", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...pastConfirmed, status: "CANCELLED" })
        sentMonths("2020-09")
        expect(await updateVenueUsage(5, { ...pastIn, status: "CANCELLED", endTime: "21:00" })).toEqual({ success: "Booking updated" })
        expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
      })
      it("refuses a combined date and time change on a past known row", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(pastConfirmed)
        expect(await updateVenueUsage(5, { ...confirmedIn, date: "2020-09-13", startTime: "18:00", endTime: "21:00" })).toEqual({ error: LOCK })
        expect(prisma.venueUsage.update).not.toHaveBeenCalled()
      })
      it("does not look up the month's request for a future known row", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...base, status: "CONFIRMED", venueNotifiedAt: new Date(), bookingRequestedAt: null })
        await updateVenueUsage(5, { ...fut, status: "CONFIRMED", purpose: "Other" })
        expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
      })
      it("gives no warning when the month has no sent request", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(pastConfirmed)
        sentMonths()
        expect(await updateVenueUsage(5, { ...confirmedIn, endTime: "21:00" })).toEqual({ success: "Booking updated" })
      })
      it("gives no warning when the times are unchanged, even on a sent month", async () => {
        asRole("PASTOR")
        ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(pastConfirmed)
        expect(await updateVenueUsage(5, { ...confirmedIn, purpose: "Other" })).toEqual({ success: "Booking updated" })
        expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
      })
    })
  })

  describe("update and the booking-request stamp", () => {
    const existing = { id: 5, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED", venueNotifiedAt: null, bookingRequestedAt: null }
    const run = async (patch: Record<string, unknown>) => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(existing)
      await updateVenueUsage(5, { ...validInput, ...patch })
      return (prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data
    }
    it.each([
      ["date", { date: "2026-09-13" }],
      ["startTime", { startTime: "18:00" }],
      ["endTime", { endTime: "21:00" }],
    ])("leaves bookingRequestedAt alone when %s changes on an unasked row (already null)", async (_n, patch) => {
      expect(await run(patch)).not.toHaveProperty("bookingRequestedAt")
    })
    it("resets bookingRequestedAt on CANCELLED -> REQUESTED so the venue is asked again", async () => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...existing, status: "CANCELLED", bookingRequestedAt: new Date() })
      await updateVenueUsage(5, { ...validInput, status: "REQUESTED" })
      const data = (prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data
      expect(data).toMatchObject({ bookingRequestedAt: null, bookingClaimId: null, bookingClaimedAt: null })
      expect(data).not.toHaveProperty("venueNotifiedAt")
    })
    it("never touches venueNotifiedAt (the venue still knows the row)", async () => {
      expect(await run({ date: "2026-09-13", status: "CANCELLED" })).not.toHaveProperty("venueNotifiedAt")
    })
    it("keeps both stamps on a status change of a known row to anything but REQUESTED", async () => {
      asRole("PASTOR")
      ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ ...existing, status: "REQUESTED", bookingRequestedAt: new Date() })
      await updateVenueUsage(5, { ...validInput, status: "CONFIRMED" })
      const data = (prisma.venueUsage.update as jest.Mock).mock.calls[0][0].data
      expect(data).not.toHaveProperty("bookingRequestedAt")
      expect(data).not.toHaveProperty("venueNotifiedAt")
    })
    it("keeps the stamp when only purpose or notes change", async () => {
      const data = await run({ purpose: "Other", notes: "n" })
      expect(data).not.toHaveProperty("bookingRequestedAt")
    })
  })

  it("update rejects an out-of-range id", async () => {
    asRole("ADMIN")
    expect(await updateVenueUsage(0, validInput)).toEqual({ error: "Invalid booking" })
  })

  it("delete gates role, checks existence, deletes and audits", async () => {
    asRole("AUDITOR")
    expect(await deleteVenueUsage(5)).toEqual({ error: "Unauthorized" })
    expect(prisma.venueUsage.delete).not.toHaveBeenCalled()

    asRole("ADMIN")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(null)
    expect(await deleteVenueUsage(5)).toEqual({ error: "Booking not found" })

    expect(await deleteVenueUsage(5)).toEqual({ success: "Booking deleted" })
    expect(prisma.venueUsage.delete).toHaveBeenCalledWith({ where: { id: 5 } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_DELETED", "VenueUsage", 5, { date: "2026-09-06" })
  })

  it("delete refuses a live row the venue knows about, but allows a cancelled one", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({
      id: 5, date: new Date("2026-09-06T00:00:00Z"), status: "CONFIRMED", venueNotifiedAt: new Date(), bookingRequestedAt: null,
    })
    expect(await deleteVenueUsage(5)).toEqual({ error: expect.stringContaining("Cancel it from the bookings list") })
    expect(prisma.venueUsage.delete).not.toHaveBeenCalled()

    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({
      id: 5, date: new Date("2026-09-06T00:00:00Z"), status: "CANCELLED", venueNotifiedAt: new Date(), bookingRequestedAt: null,
    })
    expect(await deleteVenueUsage(5)).toEqual({ success: "Booking deleted" })
    expect(prisma.venueUsage.delete).toHaveBeenCalledWith({ where: { id: 5 } })
  })
})

describe("sendVenueUsageRequest", () => {
  it.each(["VIEWER", "AUDITOR", null])("rejects role %s", async (role) => {
    asRole(role)
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: "Unauthorized" })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })

  it("rejects a bad month", async () => {
    asRole("ADMIN")
    expect(await sendVenueUsageRequest("2026-13")).toEqual({ error: "Invalid month" })
  })

  it("refuses when disabled, no contact email, or no confirmed rows", async () => {
    asRole("ADMIN")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValueOnce({ ...settings, enabled: false })
    expect(await sendVenueUsageRequest("2026-09")).toHaveProperty("error")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValueOnce({ ...settings, contactEmail: "" })
    expect(await sendVenueUsageRequest("2026-09")).toHaveProperty("error")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce([])
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: "No confirmed bookings in this month" })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect(prisma.venueUsageRequest.upsert).not.toHaveBeenCalled()
  })

  it("per-user throttle: charges key/limit/window once the send claim is held; refused send is not recorded", async () => {
    asRole("ADMIN")
    const { dbRateLimit } = jest.requireMock("@/lib/dbRateLimit")
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: expect.stringContaining("Too many venue emails") })
    expect(dbRateLimit).toHaveBeenCalledWith("venue-mail:7", 10, 10 * 60_000)
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    // claim stamp written, then cleared; no outcome row
    const upserts = (prisma.venueUsageRequest.upsert as jest.Mock).mock.calls
    expect(upserts).toHaveLength(1)
    expect((prisma.venueUsageRequest.updateMany as jest.Mock).mock.calls[0][0].data).toEqual({ sendingAt: null })
  })

  it("refunds the charged venue-mail window when no mail transport is configured, but keeps it on a plain send failure", async () => {
    asRole("ADMIN")
    const { dbRateLimitRefund } = jest.requireMock("@/lib/dbRateLimit")
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("Email not configured: x"), { code: "EMAIL_NOT_CONFIGURED" }))
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: expect.stringContaining("Could not send") })
    expect(dbRateLimitRefund).toHaveBeenCalledTimes(1)
    expect(dbRateLimitRefund).toHaveBeenCalledWith("venue-mail:7", new Date(5000))
    ;(dbRateLimitRefund as jest.Mock).mockClear()
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp"))
    await sendVenueUsageRequest("2026-09")
    expect(dbRateLimitRefund).not.toHaveBeenCalled()
  })

  it("does not charge the throttle on pre-claim refusals", async () => {
    asRole("ADMIN")
    const { dbRateLimit } = jest.requireMock("@/lib/dbRateLimit")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValueOnce([])
    await sendVenueUsageRequest("2026-09")
    expect(dbRateLimit).not.toHaveBeenCalled()
  })

  it("queries the month (all statuses for completeness) and sends only CONFIRMED rows", async () => {
    asRole("ADMIN")
    await sendVenueUsageRequest("2026-09")
    const where = (prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].where
    expect(where.status).toBeUndefined()
    expect(where.date.gte.toISOString()).toBe("2026-09-01T00:00:00.000Z")
    expect(where.date.lte.toISOString()).toBe("2026-09-30T00:00:00.000Z")
  })

  it("success: sends with CC + Reply-To (acting user fallback) and records the request", async () => {
    asRole("OFFICE_ADMIN")
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ success: "Invoice request sent" })
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.to).toBe("venue@example.com")
    expect(mail.replyTo).toBe("sam@example.com")
    expect(mail.cc).toBe("sam@example.com")
    expect(mail.subject).toContain("September 2026")
    expect(mail.text).toContain("Sunday, 6 September: 5:00 PM – 8:30 PM (3.5 hours)")
    const call = (prisma.venueUsageRequest.upsert as jest.Mock).mock.calls[1][0] // [0] is the in-flight mark
    expect(call.where).toEqual({ month: "2026-09" })
    expect(call.create).toMatchObject({ month: "2026-09", status: "SUCCESS", sentTo: "enc:venue@example.com", sentById: 7, errorMessage: null })
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_USAGE_REQUEST_SENT", "VenueUsageRequest", undefined, expect.any(Object))
  })

  it("uses venueUsage.replyToEmail as Reply-To and CCs it, deduped with ccEmail", async () => {
    asRole("ADMIN")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({
      ...settings, ccEmail: "Office@Example.com", replyToEmail: "office@example.com",
    })
    await sendVenueUsageRequest("2026-09")
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.replyTo).toBe("office@example.com")
    expect(mail.cc).toBe("Office@Example.com, sam@example.com")
  })

  it("failure: still writes the request row with FAILED + error and returns an error", async () => {
    asRole("ADMIN")
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValue(new Error("SMTP down"))
    const r = await sendVenueUsageRequest("2026-09")
    expect(r).toHaveProperty("error")
    const call = (prisma.venueUsageRequest.upsert as jest.Mock).mock.calls[1][0]
    expect(call.create).toMatchObject({ status: "FAILED", errorMessage: "Email send failed" })
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_USAGE_REQUEST_FAILED", "VenueUsageRequest", undefined, expect.any(Object))
  })

  it("clears the month's approval after a successful manual send, not after a failure", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockResolvedValue([{ id: 4 }])
    await sendVenueUsageRequest("2026-09")
    expect(prisma.venueUsageRequest.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [4] } },
      data: { approvedAt: null, approvedById: null },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_APPROVAL_CLEARED", "VenueUsageRequest", 4, { month: "2026-09", reason: "sent manually" })
    jest.clearAllMocks()
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp"))
    await sendVenueUsageRequest("2026-09")
    // Only the send's own in-flight stamp is cleared; the approval stays.
    expect(prisma.venueUsageRequest.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { approvedAt: null, approvedById: null } }))
  })

  it("refuses a second send while another send of the month is in flight (#528): no email, no approval clear", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockImplementation(async (a: { select?: Record<string, unknown> }) =>
      a.select && "sendingAt" in a.select ? { sendingAt: new Date(Date.now() - 5_000) } : null)
    const r = await sendVenueUsageRequest("2026-09")
    expect(r).toEqual({ error: INVOICE_SEND_BUSY_ERROR })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect(prisma.venueUsageRequest.updateMany).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith("/venue-usage") // so the page shows the in-flight/sent state
  })

  it("warns (still success) when the email went but the request could not be recorded", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.upsert as jest.Mock).mockResolvedValueOnce({}).mockRejectedValue(new Error("db down"))
    expect(await sendVenueUsageRequest("2026-09")).toEqual({
      success: "Invoice request sent, but it could not be recorded. Do not send it again; check the venue's inbox before retrying.",
    })
    expect(sendVenueUsageRequestEmail).toHaveBeenCalledTimes(1)
  })

  it("resend guard: already SUCCESS needs resend=true", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue({ status: "SUCCESS", sentAt: new Date(), errorMessage: null })
    expect(await sendVenueUsageRequest("2026-09")).toHaveProperty("error")
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect(await sendVenueUsageRequest("2026-09", true)).toEqual({ success: "Invoice request sent" })
    expect(sendVenueUsageRequestEmail).toHaveBeenCalledTimes(1)
  })

  it("resend guard: a sent-but-unrecorded marker also needs resend=true (#857)", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue({ status: null, sentAt: null, errorMessage: null, sentUnrecordedAt: new Date() })
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: "A request for this month was already sent. Confirm to send it again." })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })

  it("a prior FAILED request can be retried without the resend flag", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue({ status: "FAILED", sentAt: new Date(), errorMessage: "x" })
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ success: "Invoice request sent" })
  })

  it("is blocked in demo mode", async () => {
    asRole("ADMIN")
    ;(assertNotDemo as jest.Mock).mockReturnValue({ error: "demo" })
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: "demo" })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })
})

describe("getVenueRequestPreview", () => {
  it("gates role", async () => {
    asRole("VIEWER")
    expect(await getVenueRequestPreview("2026-09")).toEqual({ error: "Unauthorized" })
  })

  it("returns recipients, reply-to and totals", async () => {
    asRole("ADMIN")
    const p = await getVenueRequestPreview("2026-09")
    expect(p).toMatchObject({
      to: "venue@example.com", replyTo: "sam@example.com", rowCount: 1, totalHours: 3.5, blockedReason: null, last: null,
    })
  })

  it("returns approval state, auto-send label and incompleteness warnings", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-10-25T02:00:00Z"))
    try {
      asRole("ADMIN")
      const rows = ["04", "11", "18", "25"].map((d) => ({
        date: new Date(`2026-10-${d}T00:00:00Z`), startTime: "17:00", endTime: "20:00", status: "CONFIRMED", updatedAt: new Date("2026-08-01T00:00:00Z"),
      }))
      ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(rows)
      ;(prisma.venueUsageRequest.findUnique as jest.Mock).mockResolvedValue({
        status: null, sentAt: null, errorMessage: null, approvedAt: new Date("2026-10-24T00:00:00Z"),
        autoSent: false, approvedBy: { name: "Sam Admin" },
      })
      const p = await getVenueRequestPreview("2026-10")
      expect(p).toMatchObject({
        isCurrentMonth: true, autoSendLabel: "1 November, 9:00 AM", warnings: [], autoSent: false, canApprove: true,
        approval: { approvedAt: "2026-10-24T00:00:00.000Z", approvedBy: "Sam Admin" },
      })
      expect(p).toMatchObject({ autoSendMissed: false })
      ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(rows.slice(1))
      const q = await getVenueRequestPreview("2026-10")
      expect(q).toMatchObject({ canApprove: false })
      expect((q as { warnings: string[] }).warnings[0]).toContain("No confirmed or cancelled booking for")
      const past = await getVenueRequestPreview("2026-09")
      expect(past).toMatchObject({ isCurrentMonth: false, canApprove: false })
    } finally {
      jest.useRealTimers()
    }
  })

  it("flags a blocked month with no confirmed rows", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
    const p = await getVenueRequestPreview("2026-09")
    expect(p).toMatchObject({ blockedReason: "No confirmed bookings in this month" })
  })
})

describe("updateVenueUsageSettings", () => {
  const fd = (o: Record<string, string>) => {
    const f = new FormData()
    for (const [k, v] of Object.entries(o)) f.set(k, v)
    return f
  }
  const base = { enabled: "on", venueName: "Example Hall", contactName: "Pat", contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "" }

  it("is ADMIN only", async () => {
    asRole("PASTOR")
    expect(await updateVenueUsageSettings(undefined, fd(base))).toEqual({ error: "Unauthorized" })
    expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
  })

  it("rejects invalid emails (contact, cc, reply-to)", async () => {
    asRole("ADMIN")
    for (const k of ["contactEmail", "ccEmail", "replyToEmail"]) {
      expect(await updateVenueUsageSettings(undefined, fd({ ...base, [k]: "not-an-email" }))).toHaveProperty("error")
    }
    expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
  })

  it("requires a contact email to enable", async () => {
    asRole("ADMIN")
    expect(await updateVenueUsageSettings(undefined, fd({ ...base, contactEmail: "" }))).toHaveProperty("error")
  })

  it("saves all keys", async () => {
    asRole("ADMIN")
    const r = await updateVenueUsageSettings(undefined, fd({ ...base, replyToEmail: "office@example.com" }))
    expect(r).toEqual({ success: "Venue usage settings saved" })
    const keys = (prisma.appSetting.upsert as jest.Mock).mock.calls.map((c) => c[0].where.key)
    expect(keys).toEqual([
      "venueUsage.enabled", "venueUsage.venueName", "venueUsage.contactName",
      "venueUsage.contactEmail", "venueUsage.ccEmail", "venueUsage.replyToEmail", "venueUsage.bookingCcEmails",
    ])
    expect((prisma.appSetting.upsert as jest.Mock).mock.calls[0][0].update.value).toBe("true")
  })
})

describe("updateVenueUsageSettings calendar token (#78)", () => {
  const form = (enabled: boolean) => {
    const f = new FormData()
    for (const [k, v] of Object.entries({ venueName: "Example Hall", contactName: "Pat", contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "" })) f.set(k, v)
    if (enabled) f.set("enabled", "on")
    return f
  }
  beforeEach(() => (prisma.$queryRaw as jest.Mock).mockReset().mockResolvedValue([]))
  it("clears the stored calendar token when the feature is switched off", async () => {
    asRole("ADMIN")
    expect(await updateVenueUsageSettings(undefined, form(false))).toEqual({ success: "Venue usage settings saved" })
    expect(prisma.appSetting.deleteMany).toHaveBeenCalledWith({ where: { key: "venueUsage.calendarToken" } })
  })
  it("clears a legacy token on the off-to-on flip", async () => {
    asRole("ADMIN")
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ value: "false" }])
    expect(await updateVenueUsageSettings(undefined, form(true))).toEqual({ success: "Venue usage settings saved" })
    expect(prisma.appSetting.deleteMany).toHaveBeenCalledWith({ where: { key: "venueUsage.calendarToken" } })
  })
  it("keeps the token while the feature stays on", async () => {
    asRole("ADMIN")
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ value: "true" }])
    expect(await updateVenueUsageSettings(undefined, form(true))).toEqual({ success: "Venue usage settings saved" })
    expect(prisma.appSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "venueUsage.enabled" } }))
    expect(prisma.appSetting.deleteMany).not.toHaveBeenCalled()
  })
  it("reads the prior enabled row FOR UPDATE before writing it (#1226)", async () => {
    asRole("ADMIN")
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ value: "true" }])
    await updateVenueUsageSettings(undefined, form(true))
    const raw = prisma.$queryRaw as jest.Mock
    const sql = (raw.mock.calls[0][0] as TemplateStringsArray).join("?")
    expect(sql).toContain("venueUsage.enabled")
    expect(sql).toContain("FOR UPDATE")
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan((prisma.appSetting.upsert as jest.Mock).mock.invocationCallOrder[0])
  })
})

describe("updateVenueUsageSettings atomicity (AUD-4-34)", () => {
  it("writes every key and the audit row in one callback-form $transaction", async () => {
    asRole("ADMIN")
    const f = new FormData()
    for (const [k, v] of Object.entries({ enabled: "on", venueName: "Example Hall", contactName: "Pat", contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "" })) f.set(k, v)
    expect(await updateVenueUsageSettings(undefined, f)).toEqual({ success: "Venue usage settings saved" })
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.appSetting.upsert).toHaveBeenCalledTimes(7)
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "SETTING_UPDATED", "AppSetting", undefined, { keys: expect.arrayContaining(["venueUsage.enabled", "venueUsage.contactEmail"]) })
  })
  it("rolls back and returns the audit error when the audit write fails", async () => {
    asRole("ADMIN")
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit db down"))
    const f = new FormData()
    for (const [k, v] of Object.entries({ enabled: "on", venueName: "Example Hall", contactName: "Pat", contactEmail: "venue@example.com", ccEmail: "", replyToEmail: "" })) f.set(k, v)
    expect(await updateVenueUsageSettings(undefined, f)).toEqual({ error: expect.stringContaining("audit log") })
  })
})

describe("updateVenueUsageSettings bookingCcEmails", () => {
  it("saves bookingCcEmails normalised and rejects a bad address", async () => {
    asRole("ADMIN")
    const fd = new FormData()
    fd.set("enabled", "on"); fd.set("venueName", "Example Hall"); fd.set("contactName", "Pat Example")
    fd.set("contactEmail", "venue@example.com"); fd.set("ccEmail", ""); fd.set("replyToEmail", "")
    fd.set("bookingCcEmails", "a@example.com; A@example.com, b@example.com")
    expect(await updateVenueUsageSettings(undefined, fd)).toEqual({ success: "Venue usage settings saved" })
    const calls = (prisma.appSetting.upsert as jest.Mock).mock.calls.map((c) => c[0])
    expect(calls).toContainEqual(expect.objectContaining({
      where: { key: "venueUsage.bookingCcEmails" },
      update: { value: "a@example.com, b@example.com" },
    }))
    fd.set("bookingCcEmails", "a@example.com, nope")
    expect(await updateVenueUsageSettings(undefined, fd)).toEqual({ error: 'Booking CC: "nope" is not a valid email address' })
  })
})

describe("updateVenueUsageSettings ccEmail", () => {
  it("saves the invoice CC list normalised and rejects a bad address", async () => {
    asRole("ADMIN")
    const fd = new FormData()
    fd.set("enabled", "on"); fd.set("venueName", "Example Hall"); fd.set("contactName", "Pat Example")
    fd.set("contactEmail", "venue@example.com"); fd.set("replyToEmail", "")
    fd.set("ccEmail", "a@example.com; A@example.com, b@example.com")
    expect(await updateVenueUsageSettings(undefined, fd)).toEqual({ success: "Venue usage settings saved" })
    const calls = (prisma.appSetting.upsert as jest.Mock).mock.calls.map((c) => c[0])
    expect(calls).toContainEqual(expect.objectContaining({
      where: { key: "venueUsage.ccEmail" },
      update: { value: "a@example.com, b@example.com" },
    }))
    fd.set("ccEmail", "a@example.com, nope")
    expect(await updateVenueUsageSettings(undefined, fd)).toEqual({ error: 'Invoice CC: "nope" is not a valid email address' })
  })

  const formWith = (extra: Record<string, string>) => {
    const f = new FormData()
    f.set("enabled", "on"); f.set("venueName", "Example Hall"); f.set("contactName", "Pat Example")
    f.set("contactEmail", "venue@example.com"); f.set("replyToEmail", "")
    for (const [k, v] of Object.entries(extra)) f.set(k, v)
    return f
  }

  it("saves empty CC lists when the fields are omitted", async () => {
    asRole("ADMIN")
    expect(await updateVenueUsageSettings(undefined, formWith({}))).toEqual({ success: "Venue usage settings saved" })
    const calls = (prisma.appSetting.upsert as jest.Mock).mock.calls.map((c) => c[0])
    expect(calls).toContainEqual(expect.objectContaining({ where: { key: "venueUsage.ccEmail" }, update: { value: "" } }))
    expect(calls).toContainEqual(expect.objectContaining({ where: { key: "venueUsage.bookingCcEmails" }, update: { value: "" } }))
  })

  it("rejects a list over 1000 chars and names the field", async () => {
    asRole("ADMIN")
    const long = "a".repeat(1001)
    expect(await updateVenueUsageSettings(undefined, formWith({ ccEmail: long }))).toEqual({ error: "Invoice CC list is too long" })
    expect(await updateVenueUsageSettings(undefined, formWith({ bookingCcEmails: long }))).toEqual({ error: "Booking CC list is too long" })
  })

  it("names the field when too many addresses are given", async () => {
    asRole("ADMIN")
    const many = Array.from({ length: MAX_CC_ADDRESSES + 1 }, (_, i) => `p${i}@example.com`).join(",")
    expect(await updateVenueUsageSettings(undefined, formWith({ bookingCcEmails: many }))).toEqual({ error: `Add at most ${MAX_CC_ADDRESSES} Booking CC addresses` })
  })
})

describe("sent / in-flight month warning on every booking change (#510 #513 #509)", () => {
  const confirmedRow = { id: 5, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED", venueNotifiedAt: null, bookingRequestedAt: null }

  it("create of a CONFIRMED row in a sent month warns", async () => {
    asRole("PASTOR")
    sentMonths("2026-09")
    expect(await createVenueUsage(validInput)).toEqual({ success: "Booking added", warning: expect.stringContaining("September 2026 was already sent") })
    expect(prisma.venueUsageRequest.findMany).toHaveBeenCalledWith(sentLookup(["2026-09"]))
  })
  it("create in a month with a sent-but-unrecorded request warns it was already sent (#857)", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockImplementation(async (a: FindManyArgs) =>
      isSentLookup(a) ? [{ id: 1, month: "2026-09", status: null, sendingAt: null, sentUnrecordedAt: new Date() }] : [])
    expect(await createVenueUsage(validInput)).toEqual({ success: "Booking added", warning: expect.stringContaining("September 2026 was already sent") })
  })
  it("create of a REQUESTED row does not look the month up (not invoiced)", async () => {
    asRole("PASTOR")
    sentMonths("2026-09")
    expect(await createVenueUsage({ ...validInput, status: "REQUESTED" })).toEqual({ success: "Booking added" })
    expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
  })
  it("create in a month whose request is being sent right now warns that it may miss the change", async () => {
    asRole("PASTOR")
    sendingMonths("2026-09")
    expect(await createVenueUsage(validInput)).toEqual({ success: "Booking added", warning: expect.stringMatching(/September 2026 is being sent right now/) })
  })
  it("the in-flight lookup only counts a recent sendingAt (an abandoned mark expires)", async () => {
    asRole("PASTOR")
    sentMonths()
    const before = Date.now()
    await createVenueUsage(validInput)
    const call = (prisma.venueUsageRequest.findMany as jest.Mock).mock.calls.find(([a]) => isSentLookup(a))![0]
    const cutoff = call.where.OR[2].sendingAt.gte.getTime()
    expect(before - cutoff).toBeGreaterThanOrEqual(VENUE_SENDING_WARNING_TTL_MS - 5)
    expect(before - cutoff).toBeLessThan(VENUE_SENDING_WARNING_TTL_MS + 5_000)
  })
  it("delete of a CONFIRMED row in a sent month warns", async () => {
    asRole("ADMIN")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue(confirmedRow)
    sentMonths("2026-09")
    expect(await deleteVenueUsage(5)).toEqual({ success: "Booking deleted", warning: expect.stringContaining("September 2026 was already sent") })
  })
  it("delete of a REQUESTED row does not look the month up", async () => {
    asRole("ADMIN")
    sentMonths("2026-09")
    expect(await deleteVenueUsage(5)).toEqual({ success: "Booking deleted" })
    expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
  })
  it("update moving a CONFIRMED row out of a sent month warns about the old month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue({ ...confirmedRow, date: new Date("2026-08-30T00:00:00Z") })
    sentMonths("2026-08")
    expect(await updateVenueUsage(5, validInput)).toEqual({ success: "Booking updated", warning: expect.stringContaining("August 2026 was already sent") })
    expect(prisma.venueUsageRequest.findMany).toHaveBeenCalledWith(sentLookup(["2026-08", "2026-09"]))
  })
  it("update moving a CONFIRMED row into a sent month warns about the new month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue({ ...confirmedRow, date: new Date("2026-08-30T00:00:00Z") })
    sentMonths("2026-09")
    expect(await updateVenueUsage(5, validInput)).toEqual({ success: "Booking updated", warning: expect.stringContaining("September 2026 was already sent") })
  })
  it("update of hours on a CONFIRMED row the venue does not know (future too) warns for a sent month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue(confirmedRow)
    sentMonths("2026-09")
    expect(await updateVenueUsage(5, { ...validInput, endTime: "21:00" })).toEqual({ success: "Booking updated", warning: expect.any(String) })
  })
  it("update of purpose or notes only never looks the month up", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue(confirmedRow)
    sentMonths("2026-09")
    expect(await updateVenueUsage(5, { ...validInput, purpose: "Other", notes: "x" })).toEqual({ success: "Booking updated" })
    expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
  })
  it("setVenueUsageStatus warns for a month being sent right now", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ ...confirmedRow, id: 1, status: "REQUESTED" }])
    sendingMonths("2026-09")
    expect(await setVenueUsageStatus([1], "CONFIRMED")).toEqual({ success: "Confirmed 1 date", warning: expect.stringMatching(/being sent right now/) })
  })
  it("lists sent and in-flight months in one warning", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue({ ...confirmedRow, date: new Date("2026-08-30T00:00:00Z") })
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockImplementation(async (a: FindManyArgs) => isSentLookup(a)
      ? [{ month: "2026-08", status: "SUCCESS", sendingAt: null }, { month: "2026-09", status: null, sendingAt: new Date() }]
      : [])
    const r = await updateVenueUsage(5, validInput)
    expect(r).toMatchObject({ warning: expect.stringMatching(/August 2026 was already sent.*September 2026 is being sent right now/) })
  })
  it("addAllSundays adds only future REQUESTED rows, so it never looks the month up", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-08-31T02:00:00Z"))
    try {
      asRole("PASTOR")
      ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
      ;(prisma.venueUsage.createMany as jest.Mock).mockResolvedValue({ count: 4 })
      sentMonths("2026-09")
      expect(await addAllSundays({ month: "2026-09", startTime: "17:00", endTime: "20:00" })).not.toHaveProperty("warning")
      expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
    } finally { jest.useRealTimers() }
  })
  it("addAllSundays warns when it adds past (CONFIRMED) Sundays to an already-sent month", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-09-20T02:00:00Z"))
    try {
      asRole("PASTOR")
      ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
      ;(prisma.venueUsage.createMany as jest.Mock).mockResolvedValue({ count: 4 })
      sentMonths("2026-09")
      expect(await addAllSundays({ month: "2026-09", startTime: "17:00", endTime: "20:00" })).toMatchObject({ warning: expect.stringMatching(/September 2026 was already sent/) })
    } finally { jest.useRealTimers() }
  })
})

describe("sendVenueUsageRequest when bookings change mid-send (#509 #512)", () => {
  it("still reports sent, but tells the user the venue may have the earlier hours", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.aggregate as jest.Mock)
      .mockResolvedValueOnce(versionAt("2026-08-01T00:00:00Z")) // send claim
      .mockResolvedValueOnce(versionAt(EDITED)) // post-send re-check
    const r = await sendVenueUsageRequest("2026-09")
    expect(r).toEqual({ success: expect.stringMatching(/^Invoice request sent, but the bookings changed while it was sending.*Send again/) })
  })
  it("keeps the stale warning when the send also could not be recorded", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.aggregate as jest.Mock)
      .mockResolvedValueOnce(versionAt("2026-08-01T00:00:00Z")) // send claim
      .mockResolvedValueOnce(versionAt(EDITED)) // post-send re-check
    ;(prisma.venueUsageRequest.upsert as jest.Mock).mockResolvedValueOnce({}).mockRejectedValue(new Error("db down"))
    const { success } = (await sendVenueUsageRequest("2026-09")) as { success: string }
    expect(success).toMatch(/could not be recorded. Do not send it again/)
    expect(success).toMatch(/bookings changed while it was sending/)
  })
  it("refuses with nothing sent when the bookings changed between prepare and the send claim", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.aggregate as jest.Mock).mockResolvedValueOnce(versionAt(EDITED)) // send claim
    expect(await sendVenueUsageRequest("2026-09")).toEqual({ error: INVOICE_ROWS_CHANGED_ERROR })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })
})

describe("approval invalidation", () => {
  it("create clears an approved unsent month in the same transaction", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockResolvedValue([{ id: 9, month: "2026-09" }])
    const r = await createVenueUsage(validInput)
    expect(r).toEqual({ success: "Booking added", approvalCleared: true })
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.venueUsageRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: [9] } }, data: { approvedAt: null, approvedById: null } })
    expect(logAuditManyTx).toHaveBeenCalledWith(prisma, [expect.objectContaining({ action: "VENUE_APPROVAL_CLEARED", resourceType: "VenueUsageRequest", resourceId: 9 })])
  })
  it("a date move clears both the old and the new month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValue({ id: 5, date: new Date("2026-08-30T00:00:00Z"), venueNotifiedAt: null, bookingRequestedAt: null })
    await updateVenueUsage(5, validInput) // 2026-09-06
    expect((prisma.venueUsageRequest.findMany as jest.Mock).mock.calls[0][0].where.month).toEqual({ in: ["2026-08", "2026-09"] })
  })
  it("delete clears the row's month", async () => {
    asRole("ADMIN")
    await deleteVenueUsage(5)
    expect((prisma.venueUsageRequest.findMany as jest.Mock).mock.calls[0][0].where.month).toEqual({ in: ["2026-09"] })
  })
  it("the approval query matches null and FAILED statuses (not only != SUCCESS)", async () => {
    asRole("PASTOR")
    await createVenueUsage(validInput)
    const where = (prisma.venueUsageRequest.findMany as jest.Mock).mock.calls[0][0].where
    expect(where.approvedAt).toEqual({ not: null })
    expect(where.OR).toEqual([{ status: null }, { status: { not: "SUCCESS" } }])
  })
  it("runs the write, approval clear and audit through the tx client, and propagates a clear failure", async () => {
    asRole("PASTOR")
    const tx = {
      venueUsage: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 5 }) },
      venueUsageRequest: { findMany: jest.fn().mockRejectedValue(new Error("boom")), updateMany: jest.fn() },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx))
    await expect(createVenueUsage(validInput)).rejects.toThrow("boom")
    expect(tx.venueUsage.create).toHaveBeenCalledTimes(1)
    expect(tx.venueUsageRequest.findMany).toHaveBeenCalledTimes(1)
    expect(prisma.venueUsage.create).not.toHaveBeenCalled()
    expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("update reads the existing row via tx and returns not-found when it vanished", async () => {
    asRole("PASTOR")
    const tx = {
      venueUsage: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
      venueUsageRequest: { findMany: jest.fn(), updateMany: jest.fn() },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx))
    expect(await updateVenueUsage(5, validInput)).toEqual({ error: "Booking not found" })
    expect(tx.venueUsage.findUnique).toHaveBeenCalledTimes(1)
    expect(tx.venueUsage.update).not.toHaveBeenCalled()
    expect(prisma.venueUsage.findUnique).not.toHaveBeenCalled()
  })
  it("delete reads the existing row via tx and returns not-found when it vanished", async () => {
    asRole("ADMIN")
    const tx = {
      venueUsage: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() },
      venueUsageRequest: { findMany: jest.fn(), updateMany: jest.fn() },
    }
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb) => cb(tx))
    expect(await deleteVenueUsage(5)).toEqual({ error: "Booking not found" })
    expect(tx.venueUsage.delete).not.toHaveBeenCalled()
    expect(prisma.venueUsage.findUnique).not.toHaveBeenCalled()
  })
})

describe("addAllSundays", () => {
  const input = { month: "2026-09", startTime: "17:00", endTime: "20:00", purpose: "Sunday service" }
  beforeEach(() => { jest.useFakeTimers().setSystemTime(new Date("2026-08-31T02:00:00Z")) })
  afterEach(() => { jest.useRealTimers() })
  it("gates role, feature and input", async () => {
    asRole("VIEWER"); expect(await addAllSundays(input)).toEqual({ error: "Unauthorized" })
    asRole("PASTOR"); expect(await addAllSundays({ ...input, month: "2026-13" })).toEqual({ error: "Invalid month" })
    expect(await addAllSundays({ ...input, endTime: "16:00" })).toEqual({ error: "End time must be after the start time" })
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, enabled: false })
    expect(await addAllSundays(input)).toEqual({ error: "Venue usage is not enabled" })
  })
  it("creates REQUESTED rows for Sundays without a non-cancelled row and reports skips", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ date: new Date("2026-09-13T00:00:00Z") }])
    ;(prisma.venueUsage.createMany as jest.Mock).mockResolvedValue({ count: 3 })
    const r = await addAllSundays(input)
    expect(r).toEqual({ success: "Added 3 Sundays (1 skipped: already booked)" })
    const where = (prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].where
    expect(where.status).toEqual({ not: "CANCELLED" })
    const data = (prisma.venueUsage.createMany as jest.Mock).mock.calls[0][0].data
    expect(data.map((d: { date: Date }) => d.date.toISOString().slice(0, 10))).toEqual(["2026-09-06", "2026-09-20", "2026-09-27"])
    expect(data.every((d: { status: string; createdById: number }) => d.status === "REQUESTED" && d.createdById === 7)).toBe(true)
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 7, "VENUE_USAGE_BULK_ADDED", "VenueUsage", undefined, { month: "2026-09", added: 3, skipped: 1 })
  })
  it("books today and past Sundays as CONFIRMED (same rule as a single add), later ones as REQUESTED, and says so", async () => {
    jest.setSystemTime(new Date("2026-09-20T02:00:00Z")) // Sydney is Sun 20 Sep
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.venueUsage.createMany as jest.Mock).mockResolvedValue({ count: 4 })
    const r = await addAllSundays(input)
    const data = (prisma.venueUsage.createMany as jest.Mock).mock.calls[0][0].data as { date: Date; status: string }[]
    expect(data.map((d) => [d.date.toISOString().slice(0, 10), d.status])).toEqual([
      ["2026-09-06", "CONFIRMED"], ["2026-09-13", "CONFIRMED"], ["2026-09-20", "CONFIRMED"], ["2026-09-27", "REQUESTED"],
    ])
    expect(r).toMatchObject({ success: "Added 4 Sundays (3 as used, 1 as requested)" })
  })
  it("adds nothing when every Sunday is taken", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(["06", "13", "20", "27"].map((d) => ({ date: new Date(`2026-09-${d}T00:00:00Z`) })))
    expect(await addAllSundays(input)).toEqual({ success: "Nothing to add: every Sunday already has a booking" })
    expect(prisma.venueUsage.createMany).not.toHaveBeenCalled()
  })
  it("clears approval for the month it adds to", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.venueUsage.createMany as jest.Mock).mockResolvedValue({ count: 4 })
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockResolvedValue([{ id: 2, month: "2026-09" }])
    expect(await addAllSundays(input)).toMatchObject({ approvalCleared: true })
  })
})

describe("setVenueUsageStatus", () => {
  const rows = [
    { id: 1, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: null, venueNotifiedAt: new Date("2026-08-30T00:00:00Z") },
    { id: 2, date: new Date("2026-09-13T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "CANCELLED", bookingRequestedAt: null, venueNotifiedAt: null },
  ]
  it("gates role and validates ids", async () => {
    asRole("AUDITOR"); expect(await setVenueUsageStatus([1], "CONFIRMED")).toEqual({ error: "Unauthorized" })
    asRole("PASTOR")
    expect(await setVenueUsageStatus([], "CONFIRMED")).toEqual({ error: "Select at least one booking" })
    expect(await setVenueUsageStatus([0], "CONFIRMED")).toEqual({ error: "Invalid booking" })
    expect(await setVenueUsageStatus(Array.from({ length: 201 }, (_, i) => i + 1), "CONFIRMED")).toEqual({ error: "Too many bookings selected" })
  })
  it("updates only rows not already in the target status, audits each and clears approval", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue(rows)
    ;(prisma.venueUsageRequest.findMany as jest.Mock).mockResolvedValue([{ id: 3, month: "2026-09" }])
    const r = await setVenueUsageStatus([1, 2], "CANCELLED")
    expect(r).toEqual({ success: "Cancelled 1 date", approvalCleared: true })
    expect(prisma.venueUsage.updateMany).toHaveBeenCalledWith({ where: { id: { in: [1] } }, data: { status: "CANCELLED" } })
    expect(logAuditManyTx).toHaveBeenCalledWith(prisma, [expect.objectContaining({ userId: 7, action: "VENUE_USAGE_STATUS_CHANGED", resourceId: 1 })])
  })
  it("warns when confirming or cancelling changes CONFIRMED rows of a month whose request was already sent", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ ...rows[0], status: "REQUESTED" }])
    sentMonths("2026-09")
    expect(await setVenueUsageStatus([1], "CONFIRMED")).toEqual({ success: "Confirmed 1 date", warning: expect.stringContaining("September 2026 was already sent") })
    expect(prisma.venueUsageRequest.findMany).toHaveBeenCalledWith(sentLookup(["2026-09"]))
  })
  it("does not look up the sent month when no CONFIRMED row is affected", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ ...rows[0], status: "REQUESTED" }])
    expect(await setVenueUsageStatus([1], "CANCELLED")).toEqual({ success: "Cancelled 1 date" })
    expect(prisma.venueUsageRequest.findMany).not.toHaveBeenCalledWith(SENT_LOOKUP_ANY)
  })
  it("emails the venue about cancelled dates when asked, CC booking CCs and reply-to", async () => {
    asRole("PASTOR")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, bookingCcEmails: "sec@example.com" })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.to).toBe("venue@example.com")
    expect(mail.cc).toBe("sec@example.com, sam@example.com")
    expect(mail.replyTo).toBe("sam@example.com")
    expect(mail.subject).toBe("Booking cancellation (Example Church)")
    expect(mail.text).toContain("Sunday, 6 September")
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_CANCELLATION_EMAILED", "VenueUsage", undefined, { count: 1 })
  })
  it("emails only rows the venue knew about (asked or previously CONFIRMED)", async () => {
    asRole("PASTOR")
    const unknown = { id: 3, date: new Date("2026-09-20T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: null, venueNotifiedAt: null }
    const confirmed = { id: 4, date: new Date("2026-09-27T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "CONFIRMED", bookingRequestedAt: null, venueNotifiedAt: null }
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0], unknown, confirmed])
    await setVenueUsageStatus([1, 3, 4], "CANCELLED", { emailVenue: true })
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.text).toContain("Sunday, 6 September")
    expect(mail.text).toContain("Sunday, 27 September")
    expect(mail.text).not.toContain("Sunday, 20 September")
  })
  it("an edited row the venue was told about (venueNotifiedAt) is still emailed", async () => {
    asRole("PASTOR")
    const editedAfterAsk = { id: 5, date: new Date("2026-09-20T00:00:00Z"), startTime: "18:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: null, venueNotifiedAt: new Date("2026-08-30T00:00:00Z") }
    const claimedOnly = { id: 6, date: new Date("2026-09-27T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: new Date(), venueNotifiedAt: null }
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([editedAfterAsk, claimedOnly])
    await setVenueUsageStatus([5, 6], "CANCELLED", { emailVenue: true })
    expect((prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].select).toMatchObject({ venueNotifiedAt: true })
    const mail = (sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0]
    expect(mail.text).toContain("Sunday, 20 September")
  })
  it("falls back to bookingRequestedAt when the venueNotifiedAt write failed", async () => {
    asRole("PASTOR")
    const claimed = { id: 6, date: new Date("2026-09-27T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: new Date(), venueNotifiedAt: null }
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([claimed])
    await setVenueUsageStatus([6], "CANCELLED", { emailVenue: true })
    expect((prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].select).toMatchObject({ bookingRequestedAt: true })
    expect((sendVenueUsageRequestEmail as jest.Mock).mock.calls[0][0].text).toContain("Sunday, 27 September")
  })
  it("sends no email and says so when the venue knew about none of the cancelled rows", async () => {
    asRole("PASTOR")
    const unknown = { id: 3, date: new Date("2026-09-20T00:00:00Z"), startTime: "17:00", endTime: "20:00", status: "REQUESTED", bookingRequestedAt: null, venueNotifiedAt: null }
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([unknown])
    const r = await setVenueUsageStatus([3], "CANCELLED", { emailVenue: true })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
    expect(r).toMatchObject({ success: expect.stringContaining("venue was not emailed") })
  })
  it("keeps the cancellation and warns when the email fails", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValue(new Error("smtp"))
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toMatchObject({ success: "Cancelled 1 date", warning: expect.stringContaining("Could not email the venue") })
    expect(prisma.venueUsage.updateMany).toHaveBeenCalled()
    expect(logAudit).toHaveBeenCalledWith(7, "VENUE_CANCELLATION_EMAIL_FAILED", "VenueUsage", undefined, { count: 1 })
  })
  it("cancellation email is not throttled by the venue-mail cap", async () => {
    asRole("PASTOR")
    const { dbRateLimit } = jest.requireMock("@/lib/dbRateLimit")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    ;(dbRateLimit as jest.Mock).mockResolvedValue(false)
    await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(dbRateLimit).not.toHaveBeenCalled()
    expect(sendVenueUsageRequestEmail).toHaveBeenCalled()
  })
  it("reads each warning standalone when a sent month and an email failure combine", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ ...rows[0], status: "CONFIRMED" }])
    sentMonths("2026-09")
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValue(new Error("smtp"))
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toMatchObject({ warning: expect.stringMatching(/^The invoice request for .* was already sent .*Send again.* Could not email the venue/) })
    expect((r as { warning: string }).warning).not.toContain("Changes saved")
  })
  it("checks demo mode before reading the session", async () => {
    ;(assertNotDemo as jest.Mock).mockReturnValue({ error: "Not available in demo mode" })
    ;(auth as jest.Mock).mockClear()
    await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(auth).not.toHaveBeenCalled()
  })

  it("blocks the cancellation email in demo mode without changing anything", async () => {
    asRole("PASTOR")
    ;(assertNotDemo as jest.Mock).mockReturnValue({ error: "Not available in demo mode" })
    expect(await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })).toEqual({ error: "Not available in demo mode" })
    expect(prisma.venueUsage.updateMany).not.toHaveBeenCalled()
  })
  it("does not email for CONFIRMED", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    await setVenueUsageStatus([1], "CONFIRMED", { emailVenue: true })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })
  it("returns Booking not found when an id in the batch is missing, changing nothing", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    expect(await setVenueUsageStatus([1, 99], "CANCELLED")).toEqual({ error: "Booking not found" })
    expect(prisma.venueUsage.updateMany).not.toHaveBeenCalled()
  })
  it("dedupes repeated ids before the existence check", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    const r = await setVenueUsageStatus([1, 1, 1], "CANCELLED")
    expect(r).toEqual({ success: "Cancelled 1 date" })
    expect((prisma.venueUsage.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ id: { in: [1] } })
  })
  it("warns (no throw) when the venue has no contact email", async () => {
    asRole("PASTOR")
    ;(readVenueUsageSettings as jest.Mock).mockResolvedValue({ ...settings, contactEmail: "" })
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toMatchObject({ success: "Cancelled 1 date", warning: expect.stringContaining("no contact email") })
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })
  it("keeps success with a warning when the actor lookup throws after the cancel committed", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    ;(prisma.user.findUnique as jest.Mock).mockRejectedValue(new Error("db blip"))
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toMatchObject({ success: "Cancelled 1 date", warning: expect.stringContaining("Could not email the venue") })
    expect(prisma.venueUsage.updateMany).toHaveBeenCalled()
    expect(sendVenueUsageRequestEmail).not.toHaveBeenCalled()
  })
  it("an audit failure after a successful send adds no warning and logs no _FAILED", async () => {
    asRole("PASTOR")
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    ;(logAudit as jest.Mock).mockRejectedValue(new Error("audit down"))
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toEqual({ success: "Cancelled 1 date" })
    expect(sendVenueUsageRequestEmail).toHaveBeenCalledTimes(1)
    expect(logAudit).not.toHaveBeenCalledWith(7, "VENUE_CANCELLATION_EMAIL_FAILED", expect.anything(), undefined, expect.anything())
    spy.mockRestore()
  })
  it("an audit failure on the failed-send path still returns the warning", async () => {
    asRole("PASTOR")
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([rows[0]])
    ;(sendVenueUsageRequestEmail as jest.Mock).mockRejectedValue(new Error("smtp"))
    ;(logAudit as jest.Mock).mockRejectedValue(new Error("audit down"))
    const r = await setVenueUsageStatus([1], "CANCELLED", { emailVenue: true })
    expect(r).toMatchObject({ success: "Cancelled 1 date", warning: expect.stringContaining("Could not email the venue") })
    spy.mockRestore()
  })
})

describe("per-month row cap", () => {
  it("createVenueUsage refuses a booking that would push the month past 200 rows", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(200)
    expect(await createVenueUsage(validInput)).toEqual({ error: expect.stringMatching(/200 bookings/) })
    expect(prisma.venueUsage.create).not.toHaveBeenCalled()
    const where = (prisma.venueUsage.count as jest.Mock).mock.calls[0][0].where
    expect(where.date.gte.toISOString().slice(0, 10)).toBe("2026-09-01")
    expect(where.date.lte.toISOString().slice(0, 10)).toBe("2026-09-30")
  })
  it("createVenueUsage allows the 200th row", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(199)
    ;(prisma.venueUsage.create as jest.Mock).mockResolvedValue({ id: 1 })
    expect(await createVenueUsage(validInput)).toMatchObject({ success: "Booking added" })
  })
  it("updateVenueUsage refuses moving a row into a full month", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ id: 5, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED", venueNotifiedAt: null, bookingRequestedAt: null })
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(200)
    expect(await updateVenueUsage(5, { ...validInput, date: "2026-10-04" })).toEqual({
      error: "That month already holds the maximum of 200 bookings. Choose another date.",
    })
    expect(prisma.venueUsage.update).not.toHaveBeenCalled()
    const where = (prisma.venueUsage.count as jest.Mock).mock.calls[0][0].where
    expect(where.date.gte.toISOString().slice(0, 10)).toBe("2026-10-01")
  })
  it("updateVenueUsage within the same month skips the cap check; a vanished row is still not-found", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce({ id: 5, date: new Date("2026-09-06T00:00:00Z"), startTime: "17:00", endTime: "20:30", status: "CONFIRMED", venueNotifiedAt: null, bookingRequestedAt: null })
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(200)
    expect(await updateVenueUsage(5, { ...validInput, date: "2026-09-13" })).toMatchObject({ success: "Booking updated" })
    expect(prisma.venueUsage.count).not.toHaveBeenCalled()
    ;(prisma.venueUsage.findUnique as jest.Mock).mockResolvedValueOnce(null)
    expect(await updateVenueUsage(5, { ...validInput, date: "2026-10-04" })).toEqual({ error: "Booking not found" })
  })
  it("addAllSundays refuses when the added Sundays would exceed the cap", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.venueUsage.count as jest.Mock).mockResolvedValue(198)
    expect(await addAllSundays({ month: "2026-09", startTime: "17:00", endTime: "20:00" })).toEqual({ error: expect.stringMatching(/200 bookings/) })
    expect(prisma.venueUsage.createMany).not.toHaveBeenCalled()
  })
})

describe("setVenueUsageStatus input checks (AUD-5-55, AUD-5-58)", () => {
  it("rejects a status other than CONFIRMED or CANCELLED before any write", async () => {
    asRole("PASTOR")
    for (const bad of ["REQUESTED", "garbage", undefined, 5]) {
      expect(await setVenueUsageStatus([1], bad as unknown as "CONFIRMED")).toEqual({ error: "Invalid status" })
    }
    expect(prisma.venueUsage.updateMany).not.toHaveBeenCalled()
  })
  it("does not throw on a null opts argument for an unauthorised caller", async () => {
    asRole("AUDITOR")
    await expect(setVenueUsageStatus([1], "CANCELLED", null as unknown as { emailVenue?: boolean })).resolves.toEqual({ error: "Unauthorized" })
  })
})

describe("setVenueUsageStatus ids shape (AUD-5-58)", () => {
  it("returns the normal error for a non-array ids argument", async () => {
    asRole("PASTOR")
    for (const bad of [null, undefined, "1", { length: 1 }]) {
      expect(await setVenueUsageStatus(bad as unknown as number[], "CONFIRMED")).toEqual({ error: "Select at least one booking" })
    }
  })
})

describe("Serializable isolation (AUD-4-29)", () => {
  const SERIALIZABLE = { isolationLevel: "Serializable" }
  it("deleteVenueUsage runs Serializable", async () => {
    asRole("ADMIN")
    await deleteVenueUsage(5)
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining(SERIALIZABLE))
  })
  it("deleteVenueUsage reports busy after repeated P2034 conflicts", async () => {
    asRole("ADMIN")
    ;(prisma.$transaction as jest.Mock).mockRejectedValue(Object.assign(new Error("conflict"), { code: "P2034" }))
    expect(await deleteVenueUsage(5)).toEqual({ error: expect.stringContaining("try again") })
  })
  it("setVenueUsageStatus runs Serializable", async () => {
    asRole("PASTOR")
    ;(prisma.venueUsage.findMany as jest.Mock).mockResolvedValue([{ ...confirmedRows[0], id: 1, status: "REQUESTED" }])
    await setVenueUsageStatus([1], "CONFIRMED")
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining(SERIALIZABLE))
  })
})

