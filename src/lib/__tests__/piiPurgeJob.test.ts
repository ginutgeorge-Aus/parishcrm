/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({ prisma: { tag: "app-client" } }))
const runPiiPurgeJob = jest.fn()
jest.mock("@/lib/piiPurge", () => ({ runPiiPurgeJob: (...a: unknown[]) => runPiiPurgeJob(...a) }))
const runOncePerPeriodLocked = jest.fn()
jest.mock("@/lib/periodLease", () => {
  class LeaseLostError extends Error {}
  return { LeaseLostError, runOncePerPeriodLocked: (...a: unknown[]) => runOncePerPeriodLocked(...a) }
})
import { runPiiPurgeOncePerMonth } from "@/lib/piiPurgeJob"
import { LeaseLostError } from "@/lib/periodLease"
import { prisma as fakePrisma } from "@/lib/prisma"

// 2026-07-31T14:30Z = 1 Aug 00:30 AEST: the Sydney month, not the UTC one.
const NOW = new Date("2026-07-31T14:30:00Z")
const OUT = { registrations: { pastEvents: 0, registrations: 0, attendees: 0, orphanReminders: 0, waitlist: 0, checkouts: 0 }, membershipApplications: { applications: 0 }, sundaySchoolRegistrations: { registrations: 0 }, venueUsage: { rows: 0 } }

beforeEach(() => {
  runPiiPurgeJob.mockReset().mockResolvedValue(OUT)
  runOncePerPeriodLocked.mockReset().mockImplementation(async (_opts: unknown, fn: (held: () => boolean) => Promise<unknown>) => fn(() => true))
})

describe("runPiiPurgeOncePerMonth", () => {
  it("runs the purge under a lease keyed by the Sydney month", async () => {
    expect(await runPiiPurgeOncePerMonth(NOW)).toEqual(OUT)
    expect(runOncePerPeriodLocked.mock.calls[0][0]).toMatchObject({ settingKey: "piiPurgeLastMonth", periodKey: "2026-08", now: NOW })
    expect(runPiiPurgeJob).toHaveBeenCalledWith(fakePrisma, NOW, expect.any(Function))
  })

  it("returns empty counts without purging when this month is already done (restart re-run)", async () => {
    runOncePerPeriodLocked.mockResolvedValue("done")
    expect(await runPiiPurgeOncePerMonth(NOW)).toEqual({ registrations: null, membershipApplications: null, sundaySchoolRegistrations: null, venueUsage: null })
    expect(runPiiPurgeJob).not.toHaveBeenCalled()
  })

  it("throws when another run holds the lease, so the scheduler retries", async () => {
    runOncePerPeriodLocked.mockResolvedValue("locked")
    await expect(runPiiPurgeOncePerMonth(NOW)).rejects.toThrow(/in progress/)
  })

  it("the write check throws LeaseLostError once the lease is lost", async () => {
    let held = true
    runOncePerPeriodLocked.mockImplementation(async (_o: unknown, fn: (h: () => boolean) => Promise<unknown>) => fn(() => held))
    await runPiiPurgeOncePerMonth(NOW)
    const check = runPiiPurgeJob.mock.calls[0][2] as () => void
    expect(() => check()).not.toThrow()
    held = false
    expect(() => check()).toThrow(LeaseLostError)
  })
})
