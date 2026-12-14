import { prisma } from "@/lib/prisma"
import { sydneyMonthKey } from "@/lib/dates"
import { LeaseLostError, runOncePerPeriodLocked } from "@/lib/periodLease"
import { runPiiPurgeJob, type PiiPurgeResult } from "@/lib/piiPurge"

/** AppSetting row: `YYYY-MM` once that Sydney month's purge is done, or a `running:` lease. */
const LAST_MONTH_KEY = "piiPurgeLastMonth"
/** Renewed every third while the purge runs (see periodLease), so a long first backlog stays exclusive. */
const LEASE_MS = 30 * 60_000

const EMPTY: PiiPurgeResult = { registrations: null, membershipApplications: null, sundaySchoolRegistrations: null, venueUsage: null }

/**
 * In-app scheduler entry for the monthly PII retention purge (AUD-6-17). Runs at most once per Sydney month
 * and never concurrently: the durable month marker means a restart or deploy does not re-run it, and the
 * lease (checked before every row write) stops a second run (another replica, or a late finisher after the
 * scheduler's job timeout) from walking the same rows.
 * @param now - Tick instant; picks the Sydney month.
 * @returns Counts per purge, or empty counts when this month is already done.
 * @throws When another run holds the lease, so the scheduler retries instead of recording success.
 */
export async function runPiiPurgeOncePerMonth(now: Date = new Date()): Promise<PiiPurgeResult> {
  const r = await runOncePerPeriodLocked(
    {
      settingKey: LAST_MONTH_KEY,
      periodKey: sydneyMonthKey(now),
      leaseMs: LEASE_MS,
      now,
      logError: (message) => console.error(JSON.stringify({ level: "error", source: "piiPurge", message })),
    },
    (leaseHeld) => runPiiPurgeJob(prisma, now, () => { if (!leaseHeld()) throw new LeaseLostError() }),
  )
  if (r === "done") return EMPTY
  if (r === "locked") throw new Error("another PII purge run is in progress — will retry")
  return r
}
