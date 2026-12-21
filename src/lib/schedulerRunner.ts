import { dueJobs, initialState, recordStart, successKey, type JobName, type SchedulerState } from "@/lib/scheduler"
import { FEATURE_OFF_SKIP, type FeatureKey } from "@/lib/features"

/**
 * In-app scheduler: one timer per process, started from instrumentation.ts.
 * Replaces external cron services; the /api/cron/* routes remain as manual
 * triggers. Due jobs run concurrently; each is isolated so a throw is logged
 * and retried on a later tick, never crashing the process.
 */
export const TICK_MS = 5 * 60_000
export const FIRST_TICK_MS = 60_000
/** Above the 10-minute job leases. A job still running after this is treated as stuck and released. */
export const JOB_TIMEOUT_MS = 15 * 60_000
export type Jobs = Record<JobName, (now: Date) => Promise<unknown>>

/** Wraps a job so it skips (`{ skipped: "feature off" }`) while `key` is off. */
const gated = (key: FeatureKey, fn: Jobs[JobName]): Jobs[JobName] => async (now) =>
  (await import("@/lib/featureFlags")).skipIfFeatureOff(key, () => fn(now))

// Dynamic imports keep Prisma/email out of instrumentation's boot path until a job runs.
// `checkouts` is never gated: it settles or expires checkouts that already exist,
// which must finish even after Events is turned off.
export const DEFAULT_JOBS: Jobs = {
  // One 30-min job covers both reminder kinds: event registrants (gated by the Events feature) and rostered
  // volunteers (#629, own `reminderSentAt` markers, so independent of the event sweep).
  reminders: async (now) => {
    // Isolated: a roster failure must not stop event reminders. It is reported as a failed count so the
    // job is retried on a later tick.
    const roster = await (await import("@/lib/rosterEmail")).runRosterReminderSweep(now).catch((err: unknown) => {
      log("error", { job: "reminders", message: `roster sweep failed: ${err instanceof Error ? err.message : String(err)}` })
      return { rosterEmailsSent: 0, rosterEmailsFailed: 1 }
    })
    const events = await gated("events", async (n) => (await import("@/lib/reminderSweep")).runReminderSweep(n))(now)
    return { roster, events }
  },
  checkouts: async () => (await import("@/lib/checkoutSweep")).sweepExpiredCheckouts(),
  celebrations: gated("celebrations", async (now) => (await import("@/lib/celebrationSweep")).runCelebrationSweep(now)),
  errorDigest: async (now) => (await import("@/lib/errorDigest")).runErrorDigestOncePerWeek(now),
  clearanceDigest: gated("clearances", async (now) => (await import("@/lib/clearanceDigest")).runClearanceDigest(now)),
  // Not gated by a FEATURES flag: runVenueInvoiceJob checks venueUsage.enabled itself and returns the
  // feature-off skip so the month stays open.
  venueInvoice: async (now) => (await import("@/lib/venueInvoiceJob")).runVenueInvoiceJob(now),
  // Interval job: retries group emails left queued/failed (SMTP blip, missed immediate drain).
  groupMessages: async (now) => (await import("@/lib/groupMessageDeliver")).runGroupMessageSweep(now),
  // Daily, always on (no env flag): purges ErrorLog + RouteViewDaily older than 90 days (AUD-6-06).
  telemetryPurge: async (now) => (await import("@/lib/telemetryPurge")).runTelemetryPurge(now),
  // Monthly, on unless PII_PURGE=false: registration + membership-application PII retention purges (AUD-6-17),
  // once per Sydney month under a DB lease. Shares its rules with scripts/purge-*.ts via piiPurge.ts.
  piiPurge: async (now) => (await import("@/lib/piiPurgeJob")).runPiiPurgeOncePerMonth(now),
  // Interval job: retries Sunday School parent emails left queued/failed (OSS-14). Not gated, like groupMessages:
  // an already-queued message finishes even if Sunday School is turned off.
  ssMessages: async (now) => (await import("@/lib/sundaySchoolMessageDeliver")).runSsMessageSweep(now),
}

/** True for a gated job's feature-off result — not a success, so the period stays open. */
function skippedFeatureOff(v: unknown): boolean {
  return !!v && typeof v === "object" && (v as { skipped?: unknown }).skipped === FEATURE_OFF_SKIP.skipped
}

// Keep only numbers (recursively) so a result can never leak a name or email into logs.
function countsOnly(v: unknown): unknown {
  if (typeof v === "number") return v
  if (!v || typeof v !== "object") return undefined
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    const c = countsOnly(x)
    if (c !== undefined) out[k] = c
  }
  return out
}

// A sweep that catches per-recipient errors reports them as `failed`/`emailsFailed`
// counts instead of throwing, and sends another invocation is still delivering as
// `inFlight`; any non-zero one means the period isn't done yet.
function reportsFailures(v: unknown): boolean {
  if (!v || typeof v !== "object") return false
  return Object.entries(v).some(([k, x]) =>
    typeof x === "number" ? /failed|inflight/i.test(k) && x > 0 : reportsFailures(x))
}

function log(level: "info" | "error", fields: Record<string, unknown>): void {
  const line = JSON.stringify({ level, source: "scheduler", ...fields })
  if (level === "error") console.error(line)
  else console.log(line)
}

/**
 * Runs one job under the timeout race, then updates the in-memory state. On a
 * full success it also saves the job's last-success time (best effort, not awaited).
 * @param name - Job name.
 * @param state - In-memory schedule state.
 * @param fn - Job implementation.
 * @param now - Tick instant.
 */
async function runJob(name: JobName, state: SchedulerState, fn: Jobs[JobName], now: Date): Promise<void> {
  const s = state[name]
  recordStart(name, state, now)
  const t0 = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // A query on a dead socket never settles; without this race `running` would stay set forever.
    // A late finisher is safe: each job's DB claim/lease guards against double work.
    const result = await Promise.race([
      fn(now),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${JOB_TIMEOUT_MS / 60_000} minutes`)), JOB_TIMEOUT_MS)
        timer.unref()
      }),
    ])
    const ms = Date.now() - t0
    if (skippedFeatureOff(result)) {
      // Not recorded as the period's success: turning the feature back on
      // mid-period must still run the job this period — nor does it use up one
      // of the period's capped attempts.
      s.attempts.count = Math.max(0, s.attempts.count - 1)
      log("info", { job: name, ms, message: "skipped: feature off" })
      return
    }
    if (reportsFailures(result)) {
      log("error", { job: name, ms, message: "completed with failed or in-flight sends — will retry", result: countsOnly(result) })
      return
    }
    s.lastSuccessKey = successKey(name, now)
    log("info", { job: name, ms, result: countsOnly(result) })
    // Fire-and-forget (never rejects) so the DB write can't hold `running` set.
    void import("@/lib/jobStatus").then((m) => m.recordJobSuccess(name, new Date())).catch(() => {})
  } catch (err) {
    log("error", { job: name, ms: Date.now() - t0, message: err instanceof Error ? err.message : String(err) })
  } finally {
    clearTimeout(timer)
    s.running = false
  }
}

/** Jobs currently awaited by a tick, so shutdown can wait for them (AUD-6-08). */
const inFlight = new Set<Promise<void>>()
/** Set once shutdown starts: later ticks start nothing. */
let stopping = false

/**
 * Save the heartbeat, then run every due job once, concurrently. Never rejects: an unhandled rejection from the timer would take down the web server.
 * @param state - Scheduler state (mutated).
 * @param jobs - Job implementations.
 * @param now - Current instant.
 */
export async function tick(state: SchedulerState, jobs: Jobs, now: Date = new Date()): Promise<void> {
  if (stopping) return
  try {
    const due = dueJobs(now, state)
    // Claim every due job before awaiting any, so an overlapping tick can't pick one up too.
    for (const name of due) state[name].running = true
    // Liveness signal for /api/health: fire-and-forget so a slow DB never delays jobs.
    void import("@/lib/jobStatus").then((m) => m.recordHeartbeat(now)).catch(() => {})
    // Concurrent, not sequential: a hung job must not hold back (or keep claimed) the others.
    await Promise.all(due.map((name) => {
      const p = runJob(name, state, jobs[name], now)
      inFlight.add(p)
      return p.finally(() => inFlight.delete(p))
    }))
  } catch (err) {
    log("error", { message: `tick failed: ${err instanceof Error ? err.message : String(err)}` })
  }
}

/** How long shutdown waits for running jobs before closing the database anyway. */
const SHUTDOWN_GRACE_MS = 8_000

/**
 * Graceful stop for SIGTERM (AUD-6-08): stop new ticks, give running jobs a short grace period to finish (so
 * their claims are released rather than left to time out), then close the database connections.
 * Alone this does not hold the process up: Next's own SIGTERM handler owns process exit and does not await
 * other listeners. {@link holdExitForJobs} adds that guarantee (#1002).
 * @param disconnect - Closes the DB pool; injectable for tests.
 * @param graceMs - Max time to wait for running jobs.
 */
export async function shutdownScheduler(
  disconnect: () => Promise<unknown>,
  graceMs: number = SHUTDOWN_GRACE_MS,
): Promise<void> {
  stopping = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs) })
  await Promise.race([Promise.allSettled([...inFlight]), grace])
  clearTimeout(timer)
  try {
    await disconnect()
  } catch (err) {
    log("error", { message: `disconnect failed: ${err instanceof Error ? err.message : String(err)}` })
  }
}

/**
 * Keeps the process alive until running jobs settle (#1002). Next's SIGTERM handler closes HTTP and then
 * calls `process.exit(143)` without awaiting other listeners, so the grace in {@link shutdownScheduler} would
 * be cut short. Next exposes no shutdown hook, so this wraps `exit` once: if jobs are running, the first
 * call is deferred until {@link shutdownScheduler} finishes (bounded by `graceMs`), then forwarded with the
 * original code. With no job in flight, exit is untouched. A second `exit` call goes straight through.
 * @param disconnect - Closes the DB pool; injectable for tests.
 * @param graceMs - Max time to wait for running jobs.
 * @param proc - Process whose `exit` is wrapped; injectable for tests.
 * @returns Promise that settles when shutdown work is done.
 */
export function holdExitForJobs(
  disconnect: () => Promise<unknown>,
  graceMs: number = SHUTDOWN_GRACE_MS,
  proc: { exit: (code?: number) => never } = process,
): Promise<void> {
  const realExit = proc.exit.bind(proc)
  let release!: () => void
  const released = new Promise<void>((r) => { release = r })
  if (inFlight.size > 0) {
    let deferred = false
    proc.exit = ((code?: number) => {
      if (deferred) return realExit(code)
      deferred = true
      void released.then(() => realExit(code))
      return undefined as never
    }) as typeof proc.exit
  }
  return shutdownScheduler(disconnect, graceMs).finally(release)
}

/** Test hook: re-arm ticks after a shutdown test. */
export function resetShutdownForTests(): void {
  stopping = false
  inFlight.clear()
}

const GUARD = "__parishcrmScheduler"

/** Starts the timer once per process (the globalThis guard survives dev HMR). Returns false if already started. */
export function startScheduler(jobs: Jobs = DEFAULT_JOBS): boolean {
  const g = globalThis as Record<string, unknown>
  if (g[GUARD]) return false
  g[GUARD] = true
  const state = initialState()
  const run = () => void tick(state, jobs)
  setTimeout(() => {
    run()
    setInterval(run, TICK_MS).unref()
  }, FIRST_TICK_MS).unref()
  // On SIGTERM stop ticking and hold Next's process.exit until running jobs finish (bounded). Deliberately no
  // $disconnect: Next's own SIGTERM handler drains HTTP requests and owns the exit, and closing the pool
  // here would race in-flight requests.
  process.once("SIGTERM", () => void holdExitForJobs(async () => {}))
  // The timer only fires while the process is up — say so once, since a host that
  // scales to zero would otherwise stop every job without a signal.
  log("info", { message: "in-app scheduler started — keep the app always on, or set IN_APP_CRON=false and call /api/cron/* externally" })
  return true
}
