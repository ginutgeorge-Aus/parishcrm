/** @jest-environment node */
jest.mock("@/lib/generated/prisma/client", () => ({ Prisma: { DbNull: "DbNull" } }))
import { purgeMembershipApplicationPii, purgeRegistrationPii, purgeVenueUsageText, runPiiPurgeJob } from "@/lib/piiPurge"
import type { PrismaClient } from "@/lib/generated/prisma/client"

const NOW = new Date("2026-07-01T00:00:00Z")

/** Mock page source: returns rows with id > cursor, `take` at a time. */
function pages(ids: number[]) {
  return jest.fn(async (a: { where: { id: { gt: number } }; take: number }) =>
    ids.filter((id) => id > a.where.id.gt).slice(0, a.take).map((id) => ({ id })))
}

function mockDb(opts: { events?: number[]; undated?: number[]; regs?: number[]; waitlist?: number[]; checkouts?: number[]; apps?: number[]; ssRegs?: number[]; orphans?: number; fenceCount?: number } = {}) {
  const db = {
    event: {
      // The undated-events query has no OR; the past-retention query does.
      findMany: jest.fn(async (a: { where: { OR?: unknown } }) =>
        (a.where.OR ? (opts.events ?? []) : (opts.undated ?? [])).map((id) => ({ id }))),
    },
    registration: { findMany: pages(opts.regs ?? []), updateMany: jest.fn(async (_a: unknown) => ({ count: opts.fenceCount ?? 1 })) },
    attendee: { count: jest.fn(async () => 2), updateMany: jest.fn(async (_a: unknown) => ({})) },
    paymentReminderSend: { deleteMany: jest.fn(async () => ({ count: 0 })), count: jest.fn(async () => opts.orphans ?? 0) },
    waitlist: { findMany: pages(opts.waitlist ?? []), updateMany: jest.fn(async (_a: unknown) => ({})) },
    checkoutSession: { findMany: pages(opts.checkouts ?? []), updateMany: jest.fn(async (_a: unknown) => ({})) },
    membershipApplication: { findMany: pages(opts.apps ?? []), update: jest.fn(async (_a: unknown) => ({})) },
    sundaySchoolRegistration: { findMany: pages(opts.ssRegs ?? []), update: jest.fn(async (_a: unknown) => ({})) },
    venueUsage: { count: jest.fn(async () => 3), updateMany: jest.fn(async (_a: unknown) => ({ count: 2 })) },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  } as Record<string, any>
  return { db, client: db as unknown as PrismaClient }
}

describe("purgeRegistrationPii", () => {
  it("returns early with zero counts when no event is past retention", async () => {
    const { db, client } = mockDb()
    expect(await purgeRegistrationPii(client, { now: NOW, apply: true })).toEqual({ pastEvents: 0, registrations: 0, attendees: 0, orphanReminders: 0, waitlist: 0, checkouts: 0 })
    expect(db.registration.findMany).not.toHaveBeenCalled()
  })

  it("dry run counts every page but writes nothing", async () => {
    const { db, client } = mockDb({ events: [1], regs: [5, 6, 7], waitlist: [9], checkouts: [3, 4], orphans: 1 })
    const r = await purgeRegistrationPii(client, { now: NOW, apply: false, batchSize: 2 })
    expect(r).toEqual({ pastEvents: 1, registrations: 3, attendees: 6, orphanReminders: 1, waitlist: 1, checkouts: 2 })
    // id-cursor paging: 2 + 1 + empty page
    expect(db.registration.findMany).toHaveBeenCalledTimes(3)
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.paymentReminderSend.deleteMany).not.toHaveBeenCalled()
    expect(db.waitlist.updateMany).not.toHaveBeenCalled()
    expect(db.checkoutSession.updateMany).not.toHaveBeenCalled()
  })

  it("apply scrubs each registration in one transaction, clears Json with DbNull, and excludes anonymised rows", async () => {
    const { db, client } = mockDb({ events: [1], regs: [5], waitlist: [9], checkouts: [3], orphans: 2 })
    await purgeRegistrationPii(client, { now: NOW, apply: true })
    expect(db.registration.findMany.mock.calls[0][0]).toMatchObject({ where: { OR: [{ eventId: { in: [1] } }, { eventId: { in: [] }, createdAt: { lt: expect.any(Date) }, paymentStatus: { not: "PENDING" } }], anonymizedAt: null } })
    expect(db.$transaction).toHaveBeenCalledTimes(1)
    expect(db.paymentReminderSend.deleteMany).toHaveBeenCalledWith({ where: { registrationId: 5 } })
    expect(db.attendee.updateMany.mock.calls[0][0]).toMatchObject({ data: { answers: "DbNull" } })
    expect(db.registration.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 5, anonymizedAt: null, OR: expect.any(Array) },
      data: { customAnswers: "DbNull", anonymizedAt: NOW },
    })
    expect(db.paymentReminderSend.deleteMany).toHaveBeenCalledWith({ where: { registration: { anonymizedAt: { not: null } } } })
    expect(db.waitlist.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 9, anonymizedAt: null, OR: expect.any(Array) } })
    expect(db.checkoutSession.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 3, anonymizedAt: null, OR: expect.any(Array) } })
  })

  it("skips attendee and reminder writes when the event was re-dated mid-walk (fence matches 0 rows)", async () => {
    const { db, client } = mockDb({ events: [1], regs: [5], fenceCount: 0 })
    await purgeRegistrationPii(client, { now: NOW, apply: true })
    expect(db.registration.updateMany).toHaveBeenCalledTimes(1)
    expect(db.attendee.updateMany).not.toHaveBeenCalled()
    expect(db.paymentReminderSend.deleteMany).not.toHaveBeenCalledWith({ where: { registrationId: 5 } })
  })

  it("AUD-4-06: purges rows of undated events by their own createdAt", async () => {
    const { db, client } = mockDb({ undated: [7], regs: [5] })
    const r = await purgeRegistrationPii(client, { now: NOW, apply: true })
    expect(r.pastEvents).toBe(0)
    expect(r.registrations).toBe(1)
    expect(db.registration.findMany.mock.calls[0][0]).toMatchObject({
      where: { OR: [{ eventId: { in: [] } }, { eventId: { in: [7] }, createdAt: { lt: expect.any(Date) }, paymentStatus: { not: "PENDING" } }] },
    })
    // the write fence must also admit undated-event rows, or they would never be scrubbed
    expect(db.registration.updateMany.mock.calls[0][0].where.OR).toContainEqual({
      event: { endDate: null, date: null }, createdAt: { lt: expect.any(Date) }, paymentStatus: { not: "PENDING" },
    })
  })

  it("#1099: undated events keep PENDING registrations (read scope and write fence) so their reminder rows survive too", async () => {
    const { db, client } = mockDb({ undated: [7], regs: [5] })
    await purgeRegistrationPii(client, { now: NOW, apply: true })
    const read = db.registration.findMany.mock.calls[0][0].where.OR
    expect(read).toContainEqual(expect.objectContaining({ eventId: { in: [7] }, paymentStatus: { not: "PENDING" } }))
    const fence = db.registration.updateMany.mock.calls[0][0].where.OR
    expect(fence).toContainEqual(expect.objectContaining({ event: { endDate: null, date: null }, paymentStatus: { not: "PENDING" } }))
    // dated past events are unaffected: no paymentStatus condition on that branch
    expect(fence[0]).toEqual({ event: expect.any(Object) })
  })

  it("#1099: waitlist and checkout scopes carry no paymentStatus filter (those models have none)", async () => {
    const { db, client } = mockDb({ undated: [7], waitlist: [9], checkouts: [3] })
    await purgeRegistrationPii(client, { now: NOW, apply: true })
    expect(JSON.stringify(db.waitlist.findMany.mock.calls[0][0])).not.toContain("paymentStatus")
    expect(JSON.stringify(db.checkoutSession.updateMany.mock.calls[0][0])).not.toContain("paymentStatus")
  })
})

describe("purgeMembershipApplicationPii", () => {
  it("targets decided applications reviewed before the cutoff, and clears payload to an empty string", async () => {
    const { db, client } = mockDb({ apps: [4, 8] })
    expect(await purgeMembershipApplicationPii(client, { now: NOW, apply: true })).toEqual({ applications: 2 })
    expect(db.membershipApplication.findMany.mock.calls[0][0]).toMatchObject({
      where: { anonymizedAt: null, status: { in: ["APPROVED", "REJECTED"] }, reviewedAt: { not: null, lt: new Date("2024-07-01T00:00:00Z") } },
    })
    expect(db.membershipApplication.update).toHaveBeenCalledTimes(2)
    expect(db.membershipApplication.update.mock.calls[0][0]).toMatchObject({ where: { id: 4 }, data: { payload: "", anonymizedAt: NOW } })
  })

  it("dry run writes nothing", async () => {
    const { db, client } = mockDb({ apps: [4] })
    expect(await purgeMembershipApplicationPii(client, { now: NOW, apply: false })).toEqual({ applications: 1 })
    expect(db.membershipApplication.update).not.toHaveBeenCalled()
  })
})

describe("beforeWrite (lease check)", () => {
  it("is called before every write and stops the walk when it throws", async () => {
    const { db, client } = mockDb({ events: [1], regs: [5, 6] })
    let calls = 0
    const beforeWrite = () => { if (++calls > 1) throw new Error("lease lost") }
    await expect(purgeRegistrationPii(client, { now: NOW, apply: true, beforeWrite })).rejects.toThrow("lease lost")
    expect(db.$transaction).toHaveBeenCalledTimes(1) // second registration never written
  })

  it("is not called on a dry run", async () => {
    const { client } = mockDb({ events: [1], regs: [5], apps: [4] })
    const beforeWrite = jest.fn()
    await purgeRegistrationPii(client, { now: NOW, apply: false, beforeWrite })
    await purgeMembershipApplicationPii(client, { now: NOW, apply: false, beforeWrite })
    expect(beforeWrite).not.toHaveBeenCalled()
  })
})

describe("purgeVenueUsageText", () => {
  it("apply blanks purpose and notes on bookings older than 24 months", async () => {
    const { db, client } = mockDb()
    const beforeWrite = jest.fn()
    expect(await purgeVenueUsageText(client, { now: NOW, apply: true, beforeWrite })).toEqual({ rows: 2 })
    expect(beforeWrite).toHaveBeenCalledTimes(1)
    const arg = db.venueUsage.updateMany.mock.calls[0][0]
    expect(arg.data).toEqual({ purpose: null, notes: null })
    expect(arg.where.date.lt).toEqual(new Date("2024-07-01T00:00:00Z"))
    expect(arg.where.OR).toEqual([{ purpose: { not: null } }, { notes: { not: null } }])
  })

  it("dry run counts and writes nothing", async () => {
    const { db, client } = mockDb()
    const beforeWrite = jest.fn()
    expect(await purgeVenueUsageText(client, { now: NOW, apply: false, beforeWrite })).toEqual({ rows: 3 })
    expect(db.venueUsage.updateMany).not.toHaveBeenCalled()
    expect(beforeWrite).not.toHaveBeenCalled()
  })
})

describe("runPiiPurgeJob (monthly scheduler job)", () => {
  it("applies both purges and returns counts only", async () => {
    const { db, client } = mockDb({ events: [1], regs: [5], apps: [4], ssRegs: [8] })
    const r = await runPiiPurgeJob(client, NOW)
    expect(r.registrations).toMatchObject({ registrations: 1 })
    expect(r.membershipApplications).toEqual({ applications: 1 })
    expect(r.sundaySchoolRegistrations).toEqual({ registrations: 1 })
    expect(db.sundaySchoolRegistration.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 8 }, data: expect.objectContaining({ payload: "", anonymizedAt: NOW }) }))
    expect(r.venueUsage).toEqual({ rows: 2 })
    expect(db.$transaction).toHaveBeenCalled()
    expect(db.membershipApplication.update).toHaveBeenCalled()
  })

  it("rethrows a venue purge failure after the other purges ran", async () => {
    const { db, client } = mockDb({ apps: [4] })
    db.venueUsage.updateMany.mockRejectedValue(new Error("venue down"))
    await expect(runPiiPurgeJob(client, NOW)).rejects.toThrow("venue down")
    expect(db.membershipApplication.update).toHaveBeenCalledTimes(1)
  })

  it("still runs the membership purge when the registration purge fails, then rethrows", async () => {
    const { db, client } = mockDb({ apps: [4] })
    db.event.findMany.mockRejectedValue(new Error("db down"))
    await expect(runPiiPurgeJob(client, NOW)).rejects.toThrow("db down")
    expect(db.membershipApplication.update).toHaveBeenCalledTimes(1)
  })
})
