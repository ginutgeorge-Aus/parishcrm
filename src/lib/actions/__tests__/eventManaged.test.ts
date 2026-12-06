/** @jest-environment node */
jest.mock("@/lib/featureFlags")
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null), isDemoMode: jest.fn(() => false), DEMO_ERROR: "demo" }))
import { updateManagedEvent } from "@/lib/actions/eventManaged"
import { StaleEventError } from "@/lib/actions/eventForm"
import { auth } from "@/auth"
import { canManageEvent } from "@/lib/eventManager"
import { logAuditTx } from "@/lib/audit"
import { syncEventToWebsite } from "@/lib/websiteSync"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/eventManager", () => ({ canManageEvent: jest.fn() }))
jest.mock("@/lib/websiteSync", () => ({ syncEventToWebsite: jest.fn(async () => ({ ok: true })) }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn(async () => {}) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) }),
}))

const findUnique = jest.fn()
const updateMany = jest.fn()
const prismaMock = {
  event: {
    findUnique: (...a: unknown[]) => findUnique(...a),
    updateMany: (...a: unknown[]) => updateMany(...a),
  },
  eventImage: { upsert: jest.fn(), deleteMany: jest.fn() },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prismaMock),
}
// Lazy lookup: jest.mock is hoisted above the const declaration.
jest.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, k) => (prismaMock as Record<string | symbol, unknown>)[k] }),
}))

const stored = {
  id: 7, slug: "camp", kind: "one_off", title: "Old", description: null, category: "worship",
  date: new Date("2026-08-01T00:00:00Z"), endDate: null, recurs: null, recursLabel: null,
  startTime: null, location: null, organizers: null, registrationDeadline: null,
  reminderDaysBefore: 3,
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}
const base = { title: "New title", category: "youth", date: "2026-08-02T10:00", editVersion: "5" }

async function run(fd: FormData, id = 7) {
  try {
    return await updateManagedEvent(id, undefined, fd)
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("NEXT_REDIRECT")) return e.message
    throw e
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "5", role: "EVENT_ORGANISER" } })
  ;(canManageEvent as jest.Mock).mockResolvedValue(true)
  findUnique.mockResolvedValue(stored)
  updateMany.mockResolvedValue({ count: 1 })
})

describe("updateManagedEvent authorisation", () => {
  it("rejects an unauthenticated caller", async () => {
    ;(auth as jest.Mock).mockResolvedValue(null)
    expect(await run(form(base))).toEqual({ error: "Unauthorized" })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("rejects a non-manager before touching the event (IDOR)", async () => {
    ;(canManageEvent as jest.Mock).mockResolvedValue(false)
    expect(await run(form(base), 99)).toEqual({ error: "Unauthorized" })
    expect(canManageEvent).toHaveBeenCalledWith(5, 99, "EVENT_ORGANISER")
    expect(findUnique).not.toHaveBeenCalled()
    expect(updateMany).not.toHaveBeenCalled()
    expect(prismaMock.eventImage.upsert).not.toHaveBeenCalled()
    expect(prismaMock.eventImage.deleteMany).not.toHaveBeenCalled()
  })

  it("is blocked in demo mode before auth", async () => {
    const demo = jest.requireMock("@/lib/demoMode") as { assertNotDemo: jest.Mock }
    demo.assertNotDemo.mockReturnValueOnce({ error: "demo" })
    expect(await run(form(base))).toEqual({ error: "demo" })
    expect(auth).not.toHaveBeenCalled()
    expect(updateMany).not.toHaveBeenCalled()
  })

  it.each(["ADMIN", "PASTOR", "OFFICE_ADMIN"])("allows %s when canManageEvent is true", async (role) => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "5", role } })
    expect(await run(form(base))).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    expect(canManageEvent).toHaveBeenCalledWith(5, 7, role)
  })

  it.each(["VIEWER", "AUDITOR"])("rejects %s at the coarse role gate", async (role) => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "5", role } })
    expect(await run(form(base))).toEqual({ error: "Unauthorized" })
    expect(canManageEvent).not.toHaveBeenCalled()
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("rejects an EVENT_ORGANISER who is not a manager (canManageEvent false)", async () => {
    ;(canManageEvent as jest.Mock).mockResolvedValue(false)
    expect(await run(form(base))).toEqual({ error: "Unauthorized" })
    expect(canManageEvent).toHaveBeenCalledWith(5, 7, "EVENT_ORGANISER")
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("rejects an invalid id", async () => {
    expect(await run(form(base), -1)).toEqual({ error: "Invalid event" })
  })
})

describe("updateManagedEvent write", () => {
  it("writes only the detail columns, scoped to the event id", async () => {
    const out = await run(form({
      ...base,
      slug: "hijack", isPublished: "on", capacity: "1", bankBsb: "123-456", registrationDeadline: "2026-07-01T10:00",
    }))
    expect(out).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    const arg = updateMany.mock.calls[0][0] as { where: Record<string, unknown>; data: Record<string, unknown> }
    expect(arg.where).toEqual({ id: 7, editVersion: 5 })
    expect(Object.keys(arg.data).sort()).toEqual(
      // base moves the date, so the reminder marker is cleared too.
      ["category", "date", "description", "editVersion", "endDate", "location", "organizers", "recurs", "recursLabel", "reminderSentAt", "startTime", "title"],
    )
    expect(arg.data.title).toBe("New title")
  })

  it("clears reminderSentAt (not the sweep lease) when the date changes", async () => {
    await run(form(base))
    const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(arg.data.reminderSentAt).toBeNull()
    expect(arg.data).not.toHaveProperty("reminderClaimedAt")
  })

  it("decides clearing from the row read inside the transaction", async () => {
    // Pre-tx read matches the submitted date; in-tx read shows a concurrent move.
    findUnique
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce({ date: new Date("2026-12-01T00:00:00Z"), kind: "one_off", reminderDaysBefore: 3 })
    await run(form({ ...base, date: "2026-08-01T10:00", title: "Renamed" }))
    const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(arg.data.reminderSentAt).toBeNull()
    expect(arg.data).not.toHaveProperty("reminderClaimedAt")
  })

  describe("after a reminder was sent", () => {
    const sent = {
      ...stored, isPublished: true, reminderDaysBefore: 3, reminderSentAt: new Date("2026-07-30T00:00:00Z"),
    }
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date("2026-07-31T12:00:00Z"), advanceTimers: true })
      findUnique.mockResolvedValue(sent)
    })
    afterEach(() => jest.useRealTimers())

    it("keeps the marker on a time fix when the new date is already due", async () => {
      await run(form({ ...base, date: "2026-08-01T12:00" }))
      const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
      expect(arg.data).not.toHaveProperty("reminderSentAt")
      expect(arg.data).not.toHaveProperty("reminderClaimedAt")
    })

    it("keeps the marker on an unpublished event whose new date is already due", async () => {
      findUnique.mockResolvedValue({ ...sent, isPublished: false })
      await run(form({ ...base, date: "2026-08-01T12:00" }))
      const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
      expect(arg.data).not.toHaveProperty("reminderSentAt")
    })

    it("clears the marker when the event moves to a future date", async () => {
      await run(form({ ...base, date: "2026-09-01T10:00" }))
      const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
      expect(arg.data.reminderSentAt).toBeNull()
      expect(arg.data).not.toHaveProperty("reminderClaimedAt")
    })
  })

  it("does not clear when the in-tx read finds no row", async () => {
    findUnique.mockResolvedValueOnce(stored).mockResolvedValueOnce(null)
    await run(form(base))
    const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(arg.data).not.toHaveProperty("reminderSentAt")
  })

  it("leaves the reminder marker when the date is unchanged", async () => {
    // 2026-08-01T10:00 Sydney = stored 2026-08-01T00:00Z
    await run(form({ ...base, date: "2026-08-01T10:00" }))
    const arg = updateMany.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(arg.data).not.toHaveProperty("reminderSentAt")
    expect(arg.data).not.toHaveProperty("reminderClaimedAt")
  })

  it("keeps a recurring event's stored end date when it is submitted", async () => {
    findUnique.mockResolvedValue({
      ...stored, kind: "recurring", recurs: "every-sunday", endDate: new Date("2026-12-31T00:00:00Z"),
    })
    // The recurring form never submits `date` (no input rendered).
    const { date: _d, ...recurringBase } = base
    await run(form({ ...recurringBase, recurs: "every-sunday", endDate: "2026-12-31T11:00" }))
    const arg = updateMany.mock.calls[0][0] as { data: { date: Date | null; endDate: Date | null } }
    expect(arg.data.endDate).toEqual(new Date("2026-12-31T00:00:00.000Z"))
    expect(arg.data.date).toBeNull()
  })

  it("does not report date/endDate as changed on an unchanged recurring save", async () => {
    findUnique.mockResolvedValue({
      ...stored, kind: "recurring", date: null, recurs: "every-sunday", endDate: new Date("2026-12-31T00:00:00Z"),
      registrationDeadline: new Date("2027-06-01T00:00:00Z"),
    })
    const { date: _d, ...recurringBase } = base
    const out = await run(form({ ...recurringBase, recurs: "every-sunday", endDate: "2026-12-31T11:00" }))
    // A spurious date change would trip the registration-deadline check.
    expect(out).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    const fields = (logAuditTx as jest.Mock).mock.calls[0][5].fields as string[]
    expect(fields).not.toContain("date")
    expect(fields).not.toContain("endDate")
  })

  it("guards the write on the last-seen editVersion", async () => {
    await run(form({ ...base, editVersion: "5" }))
    const arg = updateMany.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(arg.where).toEqual({ id: 7, editVersion: 5 })
  })

  it("skips the write, audit and sync on a no-op save", async () => {
    findUnique.mockResolvedValue({
      ...stored, title: "New title", category: "youth", date: new Date("2026-08-02T00:00:00.000Z"), organizers: [],
    })
    expect(await run(form(base))).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    expect(updateMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(syncEventToWebsite).not.toHaveBeenCalled()
  })

  it("reports a stale edit", async () => {
    updateMany.mockResolvedValue({ count: 0 })
    const out = await run(form({ ...base, editVersion: "5" }))
    expect(out).toEqual({ error: expect.stringContaining("changed by someone else") })
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("does not treat a foreign Error with the sentinel text as a stale edit", async () => {
    const foreign = new Error("STALE_EVENT")
    updateMany.mockRejectedValue(foreign)
    const thrown = await run(form({ ...base, editVersion: "5" })).catch((e: unknown) => e)
    expect(thrown).toBe(foreign)
    expect(thrown).not.toBeInstanceOf(StaleEventError)
  })

  it("refuses a date that would end before the stored registration deadline", async () => {
    findUnique.mockResolvedValue({ ...stored, registrationDeadline: new Date("2026-09-01T00:00:00Z") })
    const out = await run(form(base))
    expect(out).toEqual({ error: expect.stringContaining("registration deadline") })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("rejects a submit with no editVersion (no stale-check bypass)", async () => {
    const { editVersion: _u, ...noSeen } = base
    expect(await run(form(noSeen))).toEqual({ error: "This form is out of date. Reload the page and try again." })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("allows a title-only edit despite a legacy-bad stored deadline", async () => {
    findUnique.mockResolvedValue({
      ...stored, date: new Date("2026-08-02T00:00:00Z"), registrationDeadline: new Date("2026-09-01T00:00:00Z"),
    })
    const out = await run(form({ ...base, category: "worship" }))
    expect(out).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    expect(updateMany).toHaveBeenCalled()
  })

  it("uploads a banner inside the transaction", async () => {
    const fd = form(base)
    fd.set("bannerFile", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "b.png", { type: "image/png" }))
    await run(fd)
    const arg = (prismaMock.eventImage.upsert as jest.Mock).mock.calls[0][0]
    expect(arg.where).toEqual({ eventId_kind: { eventId: 7, kind: "BANNER" } })
    expect(logAuditTx).toHaveBeenCalledWith(
      prismaMock, 5, "EVENT_UPDATED", "Event", 7,
      expect.objectContaining({ fields: expect.arrayContaining(["banner"]) }),
    )
  })

  it("rejects a banner whose bytes are not a raster image despite image/png type", async () => {
    const fd = form(base)
    fd.set("bannerFile", new File([new Uint8Array(Buffer.from("<svg onload=x>"))], "b.png", { type: "image/png" }))
    const out = await run(fd)
    expect(out).not.toBe("NEXT_REDIRECT /my-events/7/edit?saved=1")
    expect(prismaMock.eventImage.upsert).not.toHaveBeenCalled()
  })

  it("removes a banner via banner.remove", async () => {
    await run(form({ ...base, "banner.remove": "true" }))
    expect(prismaMock.eventImage.deleteMany).toHaveBeenCalledWith({ where: { eventId: 7, kind: "BANNER" } })
    expect(prismaMock.eventImage.upsert).not.toHaveBeenCalled()
  })

  it("returns validation errors without writing", async () => {
    // Valid updatedAt + date so only the blank title can fail. A blank field is
    // read as undefined (same as parseEventForm), so Zod's missing-string message
    // wins over "Title required".
    expect(await run(form({ ...base, title: "" }))).toEqual({ error: "Invalid input: expected string, received undefined" })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("returns not-found for a missing event the caller may manage", async () => {
    findUnique.mockResolvedValue(null)
    expect(await run(form(base))).toEqual({ error: "Event not found" })
  })

  it("audits changed fields + role, syncs the website", async () => {
    await run(form(base))
    expect(logAuditTx).toHaveBeenCalledWith(
      prismaMock, 5, "EVENT_UPDATED", "Event", 7,
      expect.objectContaining({ role: "EVENT_ORGANISER", fields: expect.arrayContaining(["title", "category", "date"]) }),
    )
    expect(syncEventToWebsite).toHaveBeenCalledWith(7)
  })

  it("flags a failed website sync in the redirect", async () => {
    ;(syncEventToWebsite as jest.Mock).mockResolvedValueOnce({ ok: false })
    expect(await run(form(base))).toBe("NEXT_REDIRECT /my-events/7/edit?saved=1&sync=failed")
  })
})
