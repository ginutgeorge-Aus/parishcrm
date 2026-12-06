jest.mock("@/lib/featureFlags")
import { hashToken } from "@/lib/tokenHash"
import { setVolunteerView, regenerateVolunteerToken } from "@/lib/actions/eventAccess"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    event: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
// event.ts now imports Prisma as a VALUE (for Prisma.JsonNull) — the real
// generated client bootstraps the query engine at module load and crashes
// under jsdom (no TextEncoder). Same mock shape as
// eventRegistration.validate.test.ts's jest.mock for this module.
jest.mock("@/lib/generated/prisma/client", () => ({
  Prisma: { JsonNull: "JsonNull" },
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

const asRole = (role: string | null) =>
  (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "1", role } } : null)

// Actions write the mutation + audit row in one transaction; the mock tx is the client itself.
;(prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))

beforeEach(() => jest.clearAllMocks())

describe("setVolunteerView", () => {
  it("blocks non-editors", async () => {
    asRole("VIEWER")
    expect(await setVolunteerView(1, true)).toEqual({ error: "Unauthorized" })
    expect(prisma.event.update).not.toHaveBeenCalled()
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
  })

  it("mints a token when enabling, writing only where no token exists yet", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const res = await setVolunteerView(1, true)
    expect(res).toHaveProperty("token")
    const token = (res as { token: string | null }).token
    expect(typeof token).toBe("string")
    expect(prisma.event.updateMany).toHaveBeenCalledWith({
      where: { id: 1, volunteerToken: null },
      data: { volunteerToken: hashToken(token as string) },
    })
  })

  it("writes the VOLUNTEER_VIEW_ENABLED audit row in the same transaction as the token", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await setVolunteerView(1, true)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 1, action: "VOLUNTEER_VIEW_ENABLED", resourceType: "Event", resourceId: 1 }) })
  })

  it("fails closed (audit error, no token returned) when the audit insert fails", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(new Error("db"))
    expect(await setVolunteerView(1, true)).toEqual({ error: expect.stringContaining("audit log") })
  })

  it("refuses to turn on when already on (stale tab or a lost race), so the live shared link survives", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, volunteerToken: "digest" })
    const res = await setVolunteerView(1, true)
    expect(res).toEqual({ error: "Volunteer view is already on. Reload the page." })
    expect(prisma.event.update).not.toHaveBeenCalled()
    expect(prisma.event.updateMany).toHaveBeenCalledTimes(1)
  })

  it("reports a changed state, without retrying, when another editor turned the view off after the enable missed", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, volunteerToken: null })
    expect(await setVolunteerView(1, true)).toEqual({ error: "Volunteer view changed in the meantime. Reload the page." })
    expect(prisma.event.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.event.update).not.toHaveBeenCalled()
  })

  it("nulls the token when disabling", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const res = await setVolunteerView(1, false)
    expect(res).toEqual({ token: null })
    expect(prisma.event.updateMany).toHaveBeenCalledWith({ where: { id: 1 }, data: { volunteerToken: null } })
    expect(prisma.event.update).not.toHaveBeenCalled()
  })

  it("404s a missing event when enabling", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await setVolunteerView(999, true)).toEqual({ error: "Event not found" })
  })

  it("404s a missing event when disabling", async () => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await setVolunteerView(999, false)).toEqual({ error: "Event not found" })
    expect(prisma.event.update).not.toHaveBeenCalled()
  })

  it("rejects an invalid id before any DB access", async () => {
    asRole("ADMIN")
    expect(await setVolunteerView(-1, true)).toEqual({ error: "Invalid event" })
    expect(prisma.event.findUnique).not.toHaveBeenCalled()
    expect(prisma.event.update).not.toHaveBeenCalled()
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
  })
})

describe("regenerateVolunteerToken", () => {
  it("blocks non-editors", async () => {
    asRole("AUDITOR")
    expect(await regenerateVolunteerToken(1)).toEqual({ error: "Unauthorized" })
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
    expect(prisma.event.update).not.toHaveBeenCalled()
  })

  it("sets a fresh token only while the view is on", async () => {
    asRole("PASTOR")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const res = await regenerateVolunteerToken(1)
    const token = (res as { token: string | null }).token
    expect(typeof token).toBe("string")
    expect(token).not.toBe("")
    expect(prisma.event.updateMany).toHaveBeenCalledWith({
      where: { id: 1, volunteerToken: { not: null } },
      data: { volunteerToken: hashToken(token as string) },
    })
  })

  it("refuses when the view is off, so a stale tab cannot re-enable a disabled link", async () => {
    asRole("PASTOR")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, volunteerToken: null })
    expect(await regenerateVolunteerToken(1)).toEqual({ error: "Volunteer view is off. Reload the page." })
    // Only mutation attempt: the single guarded updateMany; no unguarded or fallback write.
    expect(prisma.event.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1, volunteerToken: { not: null } } }),
    )
    expect(prisma.event.update).not.toHaveBeenCalled()
  })

  it("reports a changed state, without retrying, when another editor turned the view on after the regenerate missed", async () => {
    asRole("PASTOR")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 1, volunteerToken: "digest" })
    expect(await regenerateVolunteerToken(1)).toEqual({ error: "Volunteer view changed in the meantime. Reload the page." })
    expect(prisma.event.updateMany).toHaveBeenCalledTimes(1)
  })

  it("404s a missing event", async () => {
    asRole("PASTOR")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await regenerateVolunteerToken(999)).toEqual({ error: "Event not found" })
  })
})

describe("setVolunteerView runtime flag check (AUD-4-13)", () => {
  it.each(["true", 1, null, undefined])("rejects non-boolean enabled %p", async (v) => {
    asRole("ADMIN")
    expect(await setVolunteerView(1, v as unknown as boolean)).toEqual({ error: "Invalid request" })
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
    expect(prisma.event.update).not.toHaveBeenCalled()
  })
})

describe("ended events (crew link would 404)", () => {
  const ENDED = { error: "The event is over, so a volunteer link would not work. Turn the view off instead." }
  const past = { date: new Date("2020-01-01T00:00:00Z"), endDate: null }

  it("refuses to turn the view on for an ended event, without writing", async () => {
    asRole("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(past)
    expect(await setVolunteerView(1, true)).toEqual(ENDED)
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
  })

  it("refuses to regenerate the link for an ended event, without writing", async () => {
    asRole("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(past)
    expect(await regenerateVolunteerToken(1)).toEqual(ENDED)
    expect(prisma.event.updateMany).not.toHaveBeenCalled()
  })

  it("still lets staff turn the view off for an ended event", async () => {
    asRole("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(past)
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await setVolunteerView(1, false)).toEqual({ token: null })
  })

  it("allows a recurring event (no date), which never ends", async () => {
    asRole("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ date: null, endDate: null })
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await setVolunteerView(1, true)).toHaveProperty("token", expect.any(String))
  })

  it("allows an upcoming event", async () => {
    asRole("ADMIN")
    ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ date: new Date(Date.now() + 86_400_000), endDate: null })
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await regenerateVolunteerToken(1)).toHaveProperty("token", expect.any(String))
  })
})

describe("audit failure inside the write transaction", () => {
  const AUDIT = { error: expect.stringContaining("audit log") }
  const BUSY = { error: "Another change was in progress. Please try again." }
  const run: [string, () => Promise<unknown>][] = [
    ["enable", () => setVolunteerView(1, true)],
    ["disable", () => setVolunteerView(1, false)],
    ["regenerate", () => regenerateVolunteerToken(1)],
  ]
  it.each(run)("%s returns the audit error when the audit insert fails", async (_n, act) => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(new Error("db"))
    expect(await act()).toEqual(AUDIT)
  })
  it.each(run)("%s returns a retry message on a serialization conflict", async (_n, act) => {
    asRole("ADMIN")
    ;(prisma.event.updateMany as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
    expect(await act()).toEqual(BUSY)
  })
})
