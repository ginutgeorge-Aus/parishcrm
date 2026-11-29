/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: { rosterAssignment: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() } },
}))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/email", () => ({ sendRosterAssignmentEmail: jest.fn() }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Test Church" })) }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))

import { prisma } from "@/lib/prisma"
import { sendRosterAssignmentEmail } from "@/lib/email"
import { verifyRosterToken } from "@/lib/rosterToken"
import { rosterSecret } from "@/lib/rosterConfirm"
import { ROSTER_REMINDER_DAYS, runRosterReminderSweep, sendRosterAssignedEmail } from "@/lib/rosterEmail"

const db = (prisma as unknown as { rosterAssignment: Record<"findUnique" | "findMany" | "updateMany", jest.Mock> }).rosterAssignment
const send = sendRosterAssignmentEmail as jest.Mock

const NOW = new Date("2026-11-29T00:00:00Z")
const row = (over: Record<string, unknown> = {}) => ({
  id: 7,
  person: { firstName: "Jo", email: "enc:jo@example.com", emailConsent: true, archivedAt: null },
  slot: {
    role: { name: "Reader" },
    service: { title: "Sunday Liturgy", startsAt: new Date("2026-12-01T23:00:00Z"), endsAt: new Date("2026-12-02T00:30:00Z"), location: "Nave" },
  },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  process.env.AUTH_SECRET = "test-secret"
  process.env.AUTH_URL = "https://crm.example.org/api/auth"
  db.updateMany.mockResolvedValue({ count: 1 })
})

describe("sendRosterAssignedEmail", () => {
  it("sends an assigned email with verifiable confirm/decline links on the AUTH_URL origin", async () => {
    db.findUnique.mockResolvedValue(row())
    expect(await sendRosterAssignedEmail(7)).toBe(true)
    const [to, data] = send.mock.calls[0]
    expect(to).toBe("jo@example.com")
    expect(data).toMatchObject({ kind: "assigned", roleName: "Reader", serviceTitle: "Sunday Liturgy", location: "Nave" })
    expect(data.confirmUrl.startsWith("https://crm.example.org/roster/respond/")).toBe(true)
    const tok = decodeURIComponent(data.confirmUrl.split("/").pop())
    expect(verifyRosterToken(tok, rosterSecret(), Date.now())).toMatchObject({ assignmentId: "7", action: "confirm" })
    const dec = decodeURIComponent(data.declineUrl.split("/").pop())
    expect(verifyRosterToken(dec, rosterSecret(), Date.now())?.action).toBe("decline")
  })

  it("stamps reminderSentAt when the service is already inside the reminder window", async () => {
    const soon = new Date(Date.now() + 86_400_000)
    db.findUnique.mockResolvedValue(row({ slot: { role: { name: "Reader" }, service: { title: "T", startsAt: soon, endsAt: soon, location: "" } } }))
    await sendRosterAssignedEmail(7)
    expect(db.updateMany).toHaveBeenCalledWith({ where: { id: 7, reminderSentAt: null }, data: { reminderSentAt: expect.any(Date) } })
  })

  it("does not stamp when the service is far off", async () => {
    const far = new Date(Date.now() + 30 * 86_400_000)
    db.findUnique.mockResolvedValue(row({ slot: { role: { name: "Reader" }, service: { title: "T", startsAt: far, endsAt: far, location: "" } } }))
    await sendRosterAssignedEmail(7)
    expect(db.updateMany).not.toHaveBeenCalled()
  })

  it("sends nothing for an opted-out person", async () => {
    db.findUnique.mockResolvedValue(row({ person: { firstName: "Jo", email: "enc:a@b.c", emailConsent: false, archivedAt: null } }))
    expect(await sendRosterAssignedEmail(7)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("never throws when the send fails", async () => {
    db.findUnique.mockResolvedValue(row())
    send.mockRejectedValueOnce(new Error("smtp down"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    await expect(sendRosterAssignedEmail(7)).resolves.toBe(false)
    spy.mockRestore()
  })

  it("logs only the error class, never the message or the recipient address", async () => {
    db.findUnique.mockResolvedValue(row())
    send.mockRejectedValueOnce(new Error("550 rejected a@b.c"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    await sendRosterAssignedEmail(7)
    const logged = spy.mock.calls.map((c) => c.join(" ")).join("\n")
    spy.mockRestore()
    expect(logged).toContain("Error")
    expect(logged).not.toContain("550")
    expect(logged).not.toContain("a@b.c")
  })

  it("does not send when AUTH_URL is unset (no broken links)", async () => {
    delete process.env.AUTH_URL
    db.findUnique.mockResolvedValue(row())
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await sendRosterAssignedEmail(7)).toBe(false)
    expect(send).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe("runRosterReminderSweep", () => {
  it("selects only undeclined, unsent rows starting inside the reminder window", async () => {
    db.findMany.mockResolvedValue([])
    await runRosterReminderSweep(NOW)
    const where = db.findMany.mock.calls[0][0].where
    expect(where.status).toEqual({ not: "DECLINED" })
    expect(where.reminderSentAt).toBeNull()
    expect(where.slot.service.startsAt.gt).toEqual(NOW)
    expect(where.slot.service.startsAt.lte).toEqual(new Date(NOW.getTime() + ROSTER_REMINDER_DAYS * 86_400_000))
  })

  it("claims, sends, then stamps reminderSentAt and releases the lease", async () => {
    db.findMany.mockResolvedValue([row()])
    expect(await runRosterReminderSweep(NOW)).toEqual({ rosterEmailsSent: 1, rosterEmailsFailed: 0 })
    expect(send.mock.calls[0][1].kind).toBe("reminder")
    expect(db.updateMany.mock.calls[0][0].data).toEqual({ reminderClaimedAt: NOW })
    expect(db.updateMany.mock.calls[1][0]).toMatchObject({ data: { reminderSentAt: NOW, reminderClaimedAt: null } })
  })

  it("skips a row another run already claimed", async () => {
    db.findMany.mockResolvedValue([row()])
    db.updateMany.mockResolvedValue({ count: 0 })
    expect(await runRosterReminderSweep(NOW)).toEqual({ rosterEmailsSent: 0, rosterEmailsFailed: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  it("counts a failed send and leaves the lease so it is not marked sent", async () => {
    db.findMany.mockResolvedValue([row()])
    send.mockRejectedValueOnce(new Error("bad address a@b.c"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await runRosterReminderSweep(NOW)).toEqual({ rosterEmailsSent: 0, rosterEmailsFailed: 1 })
    expect(db.updateMany).toHaveBeenCalledTimes(1) // claim only, no sent stamp
    const logged = spy.mock.calls.map((c) => c.join(" ")).join("\n")
    spy.mockRestore()
    expect(logged).not.toContain("bad address")
    expect(logged).not.toContain("a@b.c")
  })

  it("filters opt-outs, archived people and missing emails in the query (never claimed or stamped)", async () => {
    db.findMany.mockResolvedValue([])
    await runRosterReminderSweep(NOW)
    expect(db.findMany.mock.calls[0][0].where.person).toEqual({ archivedAt: null, emailConsent: true, email: { not: null } })
  })

  it("does not mail an unreadable address, but still closes the row out", async () => {
    db.findMany.mockResolvedValue([row({ person: { firstName: "Jo", email: "enc:[decryption error]", emailConsent: true, archivedAt: null } })])
    expect(await runRosterReminderSweep(NOW)).toEqual({ rosterEmailsSent: 0, rosterEmailsFailed: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(db.updateMany.mock.calls[1][0].data.reminderSentAt).toEqual(NOW)
  })

  it("keeps a delivered row counted as sent when the stamp write keeps failing", async () => {
    db.findMany.mockResolvedValue([row()])
    db.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValue(new Error("db blip"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await runRosterReminderSweep(NOW)).toEqual({ rosterEmailsSent: 1, rosterEmailsFailed: 0 })
    expect(db.updateMany).toHaveBeenCalledTimes(4) // claim + 3 stamp attempts
    spy.mockRestore()
  })
})
