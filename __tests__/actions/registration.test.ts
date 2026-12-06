/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { markPaid, cancelRegistration, reactivateRegistration, toggleAttendeeCheckIn, resetEventRegistrations, sendPaymentReminders, lastRemindedAtByRegistration } from "@/lib/actions/registration"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { logAuditTx } from "@/lib/audit"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    registrationItem: { findMany: jest.fn(), aggregate: jest.fn() },
    registration: {
      update: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      deleteMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    attendee: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    eventManager: { findUnique: jest.fn() },
    event: { findUnique: jest.fn() },
    waitlist: { deleteMany: jest.fn(), count: jest.fn(), findMany: jest.fn() },
    checkoutSession: { deleteMany: jest.fn(), count: jest.fn() },
    $transaction: jest.fn(),
  },
}))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))

const mockSession = (role: string) =>
  (auth as jest.Mock).mockResolvedValue({ user: { role, id: "1" } })

beforeEach(() => {
  jest.clearAllMocks()
  // Interactive Serializable transaction: run the callback against the same mocks.
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: (c: unknown) => unknown) => cb(prisma))
  ;(prisma.registration.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(prisma.waitlist.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(prisma.waitlist.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.waitlist.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.registration.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.checkoutSession.deleteMany as jest.Mock).mockResolvedValue({ count: 0 })
})

describe("markPaid", () => {
  it("returns error for VIEWER", async () => {
    mockSession("VIEWER")
    const result = await markPaid(1, 1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("transitions PENDING → PAID with a status-guarded updateMany", async () => {
    mockSession("PASTOR")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PENDING", totalAmount: "10.00" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await markPaid(1, 1)
    expect(prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: 1, eventId: 1, paymentStatus: "PENDING" },
      data: { paymentStatus: "PAID" },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "REGISTRATION_PAID", "Registration", 1, { eventId: 1 })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/registrations")
  })

  it("markPaid fails closed with the audit error when the in-transaction audit write fails", async () => {
    mockSession("PASTOR")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PENDING", totalAmount: "10.00" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db"))
    expect(await markPaid(1, 1)).toEqual({ error: expect.stringContaining("audit log") })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("AUD-4-02: refuses to mark a free ($0) PENDING registration paid", async () => {
    mockSession("PASTOR")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PENDING", totalAmount: "0.00" })
    const result = await markPaid(1, 1)
    expect(result).toEqual({ error: "Nothing owing" })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("does not overwrite a registration cancelled after the status read ( race)", async () => {
    mockSession("ADMIN")
    // Read sees PENDING, but a concurrent cancel lands before the write, so the
    // guarded updateMany matches 0 rows and the re-read now shows CANCELLED.
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce({ eventId: 1, paymentStatus: "PENDING", totalAmount: "10.00" })
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const result = await markPaid(1, 1)
    expect(result).toEqual({ error: "Cannot mark a cancelled registration as paid" })
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("returns error when registration belongs to a different event (IDOR guard)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 99 })
    const result = await markPaid(1, 1)
    expect(result).toEqual({ error: "Registration not found" })
    expect(prisma.registration.update).not.toHaveBeenCalled()
  })

  it("is a no-op when already PAID (idempotent — no re-write, no duplicate audit)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PAID" })
    const result = await markPaid(1, 1)
    expect(result).toBeUndefined()
    expect(prisma.registration.update).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("blocks marking a CANCELLED registration as PAID (state-machine guard)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "CANCELLED" })
    const result = await markPaid(1, 1)
    expect(result).toEqual({ error: "Cannot mark a cancelled registration as paid" })
    expect(prisma.registration.update).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("cancelRegistration", () => {
  it("returns error for VIEWER", async () => {
    mockSession("VIEWER")
    const result = await cancelRegistration(1, 1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("updates paymentStatus to CANCELLED", async () => {
    mockSession("PASTOR")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PENDING" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await cancelRegistration(1, 1)
    expect(prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: 1, eventId: 1, paymentStatus: { not: "CANCELLED" } },
      data: { paymentStatus: "CANCELLED" },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "REGISTRATION_CANCELLED", "Registration", 1, { eventId: 1 })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/registrations")
  })

  it("returns error when registration belongs to a different event (IDOR guard)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 99 })
    const result = await cancelRegistration(1, 1)
    expect(result).toEqual({ error: "Registration not found" })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  })

  it("is a no-op when already CANCELLED (idempotent — no re-write, no duplicate audit)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "CANCELLED" })
    const result = await cancelRegistration(1, 1)
    expect(result).toBeUndefined()
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("cancels a PAID registration (refund path is allowed)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PAID" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await cancelRegistration(1, 1)
    expect(prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: 1, eventId: 1, paymentStatus: { not: "CANCELLED" } },
      data: { paymentStatus: "CANCELLED" },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "REGISTRATION_CANCELLED", "Registration", 1, { eventId: 1 })
  })

  it("returns not-found when the row is deleted between read and write", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce({ eventId: 1, paymentStatus: "PENDING" })
      .mockResolvedValueOnce(null)
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const result = await cancelRegistration(1, 1)
    expect(result).toEqual({ error: "Registration not found" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("is a no-op when a concurrent cancel won the race", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce({ eventId: 1, paymentStatus: "PENDING" })
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const result = await cancelRegistration(1, 1)
    expect(result).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("reactivateRegistration (AUD-4-12)", () => {
  const cancelled = (extra: object = {}) => ({ eventId: 1, paymentStatus: "CANCELLED", paymentRef: null, anonymizedAt: null, ...extra })

  it("returns error for VIEWER and never touches the DB", async () => {
    mockSession("VIEWER")
    expect(await reactivateRegistration(1, 1)).toEqual({ error: "Unauthorized" })
    expect(prisma.registration.findUnique).not.toHaveBeenCalled()
  })

  it("IDOR guard: registration of another event is not found", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ eventId: 99 }))
    expect(await reactivateRegistration(1, 1)).toEqual({ error: "Registration not found" })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  })

  it("is a no-op when not cancelled (no write, no audit)", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ paymentStatus: "PENDING" }))
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("reactivates to PENDING (no card payment), audits, revalidates", async () => {
    mockSession("PASTOR")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled())
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 2, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 8 } })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
    expect(prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: 1, eventId: 1, paymentStatus: "CANCELLED", anonymizedAt: null },
      data: { paymentStatus: "PENDING" },
    })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "REGISTRATION_REACTIVATED", "Registration", 1, { eventId: 1, paymentStatus: "PENDING" })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/registrations")
  })

  it("restores PENDING (never PAID) even when a paymentRef remains, since it may be refunded", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ paymentRef: "pi_x" }))
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await reactivateRegistration(1, 1)
    expect(prisma.registration.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { paymentStatus: "PENDING" } }))
  })

  it("rejects when the event is now full and writes nothing", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled())
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 3, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 8 } })
    expect(await reactivateRegistration(1, 1)).toEqual({ error: "Cannot reactivate: Adult is full" })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("rejects when the same email already has an active registration", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ emailHash: "h1" }))
    ;(prisma.registration.findFirst as jest.Mock).mockResolvedValue({ id: 9 })
    expect(await reactivateRegistration(1, 1)).toEqual({ error: "Cannot reactivate: this person already has an active registration for the event" })
    expect(prisma.registration.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventId: 1, emailHash: "h1", paymentStatus: { not: "CANCELLED" }, id: { not: 1 } },
    }))
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  })

  it("rejects when the remaining seats are offered to the waitlist", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled())
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 2, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 7 } })
    ;(prisma.waitlist.findMany as jest.Mock).mockResolvedValue([{ emailHash: "a" }, { emailHash: null }])
    ;(prisma.registration.findMany as jest.Mock).mockResolvedValue([])
    expect(await reactivateRegistration(1, 1)).toEqual({ error: "Cannot reactivate: the remaining Adult seats are offered to the waitlist" })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  })

  it("ignores notified waitlisters who already hold an active registration", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled())
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 2, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 7 } })
    ;(prisma.waitlist.findMany as jest.Mock).mockResolvedValue([{ emailHash: "a" }, { emailHash: "b" }])
    ;(prisma.registration.findMany as jest.Mock).mockResolvedValue([{ emailHash: "a" }, { emailHash: "b" }])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
  })

  it("does not count the reactivated person's own notified waitlist offer", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ emailHash: "h1" }))
    ;(prisma.registration.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 2, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 8 } })
    ;(prisma.waitlist.findMany as jest.Mock).mockResolvedValue([{ emailHash: "h1" }])
    ;(prisma.registration.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
  })

  it("skips the capacity check for unlimited ticket types", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled())
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 50, ticketTypeId: 5, ticketType: { name: "Adult", capacity: null } },
    ])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
    expect(prisma.registrationItem.aggregate).not.toHaveBeenCalled()
  })

  it("refuses a purged (anonymised) registration", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue(cancelled({ anonymizedAt: new Date() }))
    const r = await reactivateRegistration(1, 1)
    expect(r?.error).toMatch(/purged/)
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  })

  it("lost race: purged after the outer read is refused, not revived", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce(cancelled())
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED", anonymizedAt: null }) // in-tx re-read
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED", anonymizedAt: new Date() })
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const r = await reactivateRegistration(1, 1)
    expect(r?.error).toMatch(/purged/)
  })

  it("lost race: concurrently reactivated is a no-op", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce(cancelled())
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED" }) // in-tx re-read
      .mockResolvedValueOnce({ paymentStatus: "PENDING" })
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("purged inside the tx: purge error, not a false 'full'", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce(cancelled())
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED", anonymizedAt: new Date() }) // in-tx re-read
      .mockResolvedValueOnce({ paymentStatus: "CANCELLED", anonymizedAt: new Date() })
    const r = await reactivateRegistration(1, 1)
    expect(r?.error).toMatch(/purged/)
    expect(prisma.registrationItem.aggregate).not.toHaveBeenCalled()
  })

  it("already reactivated inside the tx: no capacity check (no false 'full'), no write", async () => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock)
      .mockResolvedValueOnce(cancelled())
      .mockResolvedValueOnce({ paymentStatus: "PENDING" }) // in-tx re-read: concurrent reactivate won
      .mockResolvedValueOnce({ paymentStatus: "PENDING", anonymizedAt: null })
    ;(prisma.registrationItem.findMany as jest.Mock).mockResolvedValue([
      { quantity: 3, ticketTypeId: 5, ticketType: { name: "Adult", capacity: 10 } },
    ])
    ;(prisma.registrationItem.aggregate as jest.Mock).mockResolvedValue({ _sum: { quantity: 9 } })
    expect(await reactivateRegistration(1, 1)).toBeUndefined()
    expect(prisma.registrationItem.aggregate).not.toHaveBeenCalled()
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("toggleAttendeeCheckIn", () => {
  it("returns error for VIEWER", async () => {
    mockSession("VIEWER")
    expect(await toggleAttendeeCheckIn(1, 1, true)).toEqual({ error: "Unauthorized" })
  })

  it("rejects when attendee belongs to a different event (IDOR)", async () => {
    mockSession("ADMIN")
    ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 99 } } })
    expect(await toggleAttendeeCheckIn(1, 1, true)).toEqual({ error: "Attendee not found" })
    expect(prisma.attendee.update).not.toHaveBeenCalled()
  })

  it("sets checkedInAt when checking in", async () => {
    mockSession("OFFICE_ADMIN")
    ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 1 } } })
    ;(prisma.attendee.update as jest.Mock).mockResolvedValue({})
    await toggleAttendeeCheckIn(5, 1, true)
    expect(prisma.attendee.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { checkedInAt: expect.any(Date) } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "ATTENDEE_CHECKED_IN", "Attendee", 5, { eventId: 1 })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/check-in")
  })

  it("clears checkedInAt when checking out", async () => {
    mockSession("ADMIN")
    ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 1 } } })
    ;(prisma.attendee.update as jest.Mock).mockResolvedValue({})
    await toggleAttendeeCheckIn(5, 1, false)
    expect(prisma.attendee.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { checkedInAt: null } })
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "ATTENDEE_CHECKED_OUT", "Attendee", 5, { eventId: 1 })
  })

  it("revalidates both the admin and organiser check-in pages", async () => {
    mockSession("ADMIN")
    ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 1 } } })
    ;(prisma.attendee.update as jest.Mock).mockResolvedValue({})
    await toggleAttendeeCheckIn(5, 1, true)
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/check-in")
    expect(revalidatePath).toHaveBeenCalledWith("/my-events/1/check-in")
  })

  // EVENT_ORGANISER had no path to check attendees in for an event they
  // manage — the check was canEdit-only (ADMIN|PASTOR|OFFICE_ADMIN).
  describe("EVENT_ORGANISER", () => {
    it("rejects an organiser not assigned to this event", async () => {
      mockSession("EVENT_ORGANISER")
      ;(prisma.eventManager.findUnique as jest.Mock).mockResolvedValue(null)
      expect(await toggleAttendeeCheckIn(5, 1, true)).toEqual({ error: "Unauthorized" })
      expect(prisma.attendee.update).not.toHaveBeenCalled()
    })

    it("allows an organiser assigned to this event to check an attendee in", async () => {
      mockSession("EVENT_ORGANISER")
      ;(prisma.eventManager.findUnique as jest.Mock).mockResolvedValue({ id: 1 })
      ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 1 } } })
      ;(prisma.attendee.update as jest.Mock).mockResolvedValue({})
      const result = await toggleAttendeeCheckIn(5, 1, true)
      expect(result).toBeUndefined()
      expect(prisma.attendee.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { checkedInAt: expect.any(Date) } })
    })

    it("still enforces the IDOR check for an assigned organiser", async () => {
      mockSession("EVENT_ORGANISER")
      ;(prisma.eventManager.findUnique as jest.Mock).mockResolvedValue({ id: 1 })
      ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 99 } } })
      expect(await toggleAttendeeCheckIn(5, 1, true)).toEqual({ error: "Attendee not found" })
      expect(prisma.attendee.update).not.toHaveBeenCalled()
    })
  })
})

describe("resetEventRegistrations", () => {
  // $transaction([...]) resolves to the array of per-op results.
  const wireTransaction = () => {
    ;(prisma.registration.deleteMany as jest.Mock).mockResolvedValue({ count: 3 })
    ;(prisma.waitlist.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.checkoutSession.deleteMany as jest.Mock).mockResolvedValue({ count: 2 })
  }

  it("returns Unauthorized for a non-ADMIN editor (PASTOR)", async () => {
    mockSession("PASTOR")
    const result = await resetEventRegistrations(1)
    expect(result).toEqual({ error: "Unauthorized" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("returns Unauthorized for OFFICE_ADMIN", async () => {
    mockSession("OFFICE_ADMIN")
    expect(await resetEventRegistrations(1)).toEqual({ error: "Unauthorized" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("returns Event not found for a missing event", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await resetEventRegistrations(1)).toEqual({ error: "Event not found" })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it("refuses to reset a published event", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: true })
    expect(await resetEventRegistrations(1)).toEqual({
      error: "This event is published — reset is disabled.",
    })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  // unpublish is a reversible one-click toggle, so a published event that
  // took PAID Stripe registrations could be unpublished then reset — irreversible
  // loss of paid records under the no-refund policy. Guard on registration
  // HISTORY, not publish state: refuse (and delete nothing) if any non-CANCELLED
  // registration exists, even on an unpublished event.
  it("refuses to reset an unpublished event with a PAID registration and deletes nothing", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(1)
    const result = await resetEventRegistrations(1)
    expect(result).toEqual({ error: expect.stringContaining("registration") })
    expect(prisma.registration.count).toHaveBeenCalledWith({
      where: { eventId: 1, paymentStatus: { not: "CANCELLED" } },
    })
    expect(prisma.registration.deleteMany).not.toHaveBeenCalled()
    expect(prisma.waitlist.deleteMany).not.toHaveBeenCalled()
    expect(prisma.checkoutSession.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("refuses to reset while a card checkout is OPEN and deletes nothing", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(1)
    const result = await resetEventRegistrations(1)
    expect(result).toEqual({ error: expect.stringContaining("payment is in progress") })
    expect(prisma.checkoutSession.count).toHaveBeenCalledWith({ where: { eventId: 1, fundraiserEntryId: null, OR: [{ status: "OPEN" }, { status: "EXPIRED", registrationId: null, payload: { not: "" } }, { status: "EXPIRED", registrationId: { not: null }, OR: [{ expiredAt: { gte: expect.any(Date) } }, { expiredAt: null, expiresAt: { gte: expect.any(Date) } }] }] } })
    expect(prisma.registration.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("refuses to reset when a COMPLETED/UNFULFILLED checkout records money taken", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    const result = await resetEventRegistrations(1)
    expect(result).toEqual({ error: expect.stringContaining("card payment records") })
    expect(prisma.registration.deleteMany).not.toHaveBeenCalled()
  })

  it("refuses to reset when a CANCELLED registration still carries a paymentRef", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(0)
    const result = await resetEventRegistrations(1)
    expect(result).toEqual({ error: expect.stringContaining("card payment records") })
    expect(prisma.registration.deleteMany).not.toHaveBeenCalled()
  })

  it("deletes registrations, waitlist and checkout sessions for a draft event and logs counts", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(0)
    wireTransaction()
    const result = await resetEventRegistrations(1)
    expect(result).toBeUndefined()
    // Each deleteMany scoped to the event.
    expect(prisma.registration.deleteMany).toHaveBeenCalledWith({ where: { eventId: 1 } })
    expect(prisma.waitlist.deleteMany).toHaveBeenCalledWith({ where: { eventId: 1 } })
    // Fundraiser staging rows (fundraiserEntryId set) must survive a reset.
    expect(prisma.checkoutSession.deleteMany).toHaveBeenCalledWith({ where: { eventId: 1, fundraiserEntryId: null, status: "EXPIRED" } })
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(logAuditTx).toHaveBeenCalledWith(prisma, 1, "EVENT_REGISTRATIONS_RESET", "Event", 1, {
      deletedRegistrations: 3,
      deletedWaitlist: 1,
      deletedCheckouts: 2,
    })
    expect(revalidatePath).toHaveBeenCalledWith("/events/1/registrations")
  })
  it("runs guards and deletes in one Serializable transaction (#3371)", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(0)
    await resetEventRegistrations(1)
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
  })

  it("refuses when the event was published between the pre-check and the transaction", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock)
      .mockResolvedValueOnce({ id: 1, isPublished: false })
      .mockResolvedValueOnce({ isPublished: true })
    expect(await resetEventRegistrations(1)).toEqual({ error: "This event is published — reset is disabled." })
    expect(prisma.registration.deleteMany).not.toHaveBeenCalled()
  })

  it("retries on a P2034 serialization race, then succeeds", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.$transaction as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("race"), { code: "P2034" }))
    expect(await resetEventRegistrations(1)).toBeUndefined()
    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
  })

  it("returns a friendly error after repeated P2034 races", async () => {
    mockSession("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.$transaction as jest.Mock).mockRejectedValue(Object.assign(new Error("race"), { code: "P2034" }))
    expect(await resetEventRegistrations(1)).toEqual({ error: expect.stringContaining("registering for this event right now") })
    expect(prisma.$transaction).toHaveBeenCalledTimes(3)
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

// AUD-4-13: runtime argument checks (server-action args are only typed, not validated)
describe("AUD-4-13 runtime argument checks", () => {
  const bad = [0, -1, 1.5, 2147483648, Number.NaN, "7" as unknown as number, [7] as unknown as number]

  it.each(bad)("markPaid rejects invalid id %p before any DB call", async (v) => {
    mockSession("ADMIN")
    expect(await markPaid(v, 1)).toEqual({ error: "Registration not found" })
    expect(await markPaid(1, v)).toEqual({ error: "Registration not found" })
    expect(prisma.registration.findUnique).not.toHaveBeenCalled()
  })

  it.each(bad)("cancelRegistration rejects invalid id %p before any DB call", async (v) => {
    mockSession("ADMIN")
    expect(await cancelRegistration(v, 1)).toEqual({ error: "Registration not found" })
    expect(await cancelRegistration(1, v)).toEqual({ error: "Registration not found" })
    expect(prisma.registration.findUnique).not.toHaveBeenCalled()
  })

  it.each([0, -1, 1.5, Number.NaN, 2 ** 31, "3" as unknown as number])("toggleAttendeeCheckIn rejects invalid id %p", async (v) => {
    mockSession("ADMIN")
    expect(await toggleAttendeeCheckIn(v, 1, true)).toEqual({ error: "Attendee not found" })
    expect(await toggleAttendeeCheckIn(1, v, true)).toEqual({ error: "Attendee not found" })
    expect(prisma.attendee.findUnique).not.toHaveBeenCalled()
  })

  it("toggleAttendeeCheckIn rejects a non-boolean checkIn flag", async () => {
    mockSession("ADMIN")
    expect(await toggleAttendeeCheckIn(1, 1, "false" as unknown as boolean)).toEqual({ error: "Invalid request" })
    expect(prisma.attendee.findUnique).not.toHaveBeenCalled()
  })

  it("sendPaymentReminders rejects malformed rows / eventId / message", async () => {
    mockSession("ADMIN")
    const notRows = "x" as unknown as { registrationId: number }[]
    expect(await sendPaymentReminders(1, notRows, "hi")).toEqual({ error: "Invalid request" })
    expect(await sendPaymentReminders(1, [{ registrationId: "1" as unknown as number }], "hi")).toEqual({ error: "Invalid request" })
    expect(await sendPaymentReminders(1, [null as unknown as { registrationId: number }], "hi")).toEqual({ error: "Invalid request" })
    expect(await sendPaymentReminders(0, [{ registrationId: 1 }], "hi")).toEqual({ error: "Invalid request" })
    expect(await sendPaymentReminders(1, [{ registrationId: 1 }], 5 as unknown as string)).toEqual({ error: "Invalid request" })
    expect(prisma.event.findUnique).not.toHaveBeenCalled()
  })

  it("toggleAttendeeCheckIn: EVENT_ORGANISER with out-of-int4 id makes no DB call", async () => {
    mockSession("EVENT_ORGANISER")
    expect(await toggleAttendeeCheckIn(1, 2 ** 31, true)).toEqual({ error: "Attendee not found" })
    expect(await toggleAttendeeCheckIn(2 ** 31, 1, true)).toEqual({ error: "Attendee not found" })
    expect(prisma.eventManager.findUnique).not.toHaveBeenCalled()
    expect(prisma.attendee.findUnique).not.toHaveBeenCalled()
  })

  it.each([0, -1, 2 ** 31, Number.NaN])("lastRemindedAtByRegistration returns {} for invalid eventId %p", async (v) => {
    mockSession("EVENT_ORGANISER")
    expect(await lastRemindedAtByRegistration(v)).toEqual({})
    expect(prisma.eventManager.findUnique).not.toHaveBeenCalled()
  })
})

describe("audit failure inside the write transaction", () => {
  const AUDIT = { error: expect.stringContaining("audit log") }
  beforeEach(() => {
    mockSession("ADMIN")
    ;(prisma.registration.findUnique as jest.Mock).mockResolvedValue({ eventId: 1, paymentStatus: "PENDING" })
    ;(prisma.registration.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.attendee.findUnique as jest.Mock).mockResolvedValue({ registrationItem: { registration: { eventId: 1 } } })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, isPublished: false })
    ;(prisma.registration.count as jest.Mock).mockResolvedValue(0)
    ;(prisma.checkoutSession.count as jest.Mock).mockResolvedValue(0)
  })
  it.each([
    ["cancel", () => cancelRegistration(1, 1)],
    ["check-in", () => toggleAttendeeCheckIn(5, 1, true)],
    ["reset", () => resetEventRegistrations(1)],
  ] as const)("%s returns the audit error and revalidates nothing", async (_n, act) => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db"))
    expect(await act()).toEqual(AUDIT)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it.each([
    ["cancel", () => cancelRegistration(1, 1)],
    ["check-in", () => toggleAttendeeCheckIn(5, 1, true)],
  ] as const)("%s returns a retry message on a serialization conflict", async (_n, act) => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
    expect(await act()).toEqual({ error: "Another change was in progress. Please try again." })
  })
})
