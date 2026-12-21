/** @jest-environment node */
import { initialState } from "@/lib/scheduler"
import { tick, startScheduler, shutdownScheduler, holdExitForJobs, resetShutdownForTests, FIRST_TICK_MS, TICK_MS, JOB_TIMEOUT_MS, type Jobs } from "@/lib/schedulerRunner"

const mockStatus = { recordHeartbeat: jest.fn(async () => {}), recordJobSuccess: jest.fn(async () => {}) }
jest.mock("@/lib/jobStatus", () => ({ recordHeartbeat: (...a: unknown[]) => mockStatus.recordHeartbeat(...(a as [])), recordJobSuccess: (...a: unknown[]) => mockStatus.recordJobSuccess(...(a as [])) }))

const NOW = new Date("2026-07-01T17:00:00Z") // Thu 03:00 AEST — only reminders/checkouts due

function jobs(overrides: Partial<Jobs> = {}): Jobs {
  return {
    reminders: jest.fn(async () => ({ eventsReminded: 0 })),
    checkouts: jest.fn(async () => ({ expired: 0 })),
    celebrations: jest.fn(async () => ({})),
    errorDigest: jest.fn(async () => ({})),
    clearanceDigest: jest.fn(async () => ({})),
    venueInvoice: jest.fn(async () => ({})),
    groupMessages: jest.fn(async () => ({})),
    telemetryPurge: jest.fn(async () => ({})),
    piiPurge: jest.fn(async () => ({})),
    ssMessages: jest.fn(async () => ({})),
    ...overrides,
  }
}

const OLD_CLEARANCE_DIGEST = process.env.CLEARANCE_DIGEST
beforeEach(() => {
  process.env.CLEARANCE_DIGEST = "true" // explicit on; the default is also on (AUD-5-36)
  jest.spyOn(console, "log").mockImplementation(() => {})
  jest.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  if (OLD_CLEARANCE_DIGEST === undefined) delete process.env.CLEARANCE_DIGEST
  else process.env.CLEARANCE_DIGEST = OLD_CLEARANCE_DIGEST
  jest.restoreAllMocks()
})

describe("tick", () => {
  it("saves a heartbeat every tick and each job's last success", async () => {
    mockStatus.recordHeartbeat.mockClear(); mockStatus.recordJobSuccess.mockClear()
    await tick(initialState(), jobs(), NOW)
    await new Promise((r) => setImmediate(r)) // status writes are fire-and-forget
    expect(mockStatus.recordHeartbeat).toHaveBeenCalledWith(NOW)
    expect(mockStatus.recordJobSuccess).toHaveBeenCalledWith("reminders", expect.any(Date))
    expect(mockStatus.recordJobSuccess).toHaveBeenCalledWith("checkouts", expect.any(Date))
  })

  it("does not save last success for a job that throws", async () => {
    mockStatus.recordJobSuccess.mockClear()
    await tick(initialState(), jobs({ reminders: jest.fn(async () => { throw new Error("x") }) }), NOW)
    expect(mockStatus.recordJobSuccess).not.toHaveBeenCalledWith("reminders", expect.any(Date))
  })

  it("runs the monthly clearance digest on the 1st and records the month as its success key", async () => {
    const s = initialState(); const j = jobs()
    const first = new Date("2026-06-30T21:00:00Z") // Wed 2026-07-01 07:00 AEST
    await tick(s, j, first)
    expect(j.clearanceDigest).toHaveBeenCalledWith(first)
    expect(s.clearanceDigest.lastSuccessKey).toBe("2026-07")
    await tick(s, j, new Date("2026-06-30T22:00:00Z"))
    expect(j.clearanceDigest).toHaveBeenCalledTimes(1)
  })

  it("keeps the digest open when sends failed (failed > 0), so a later tick retries it", async () => {
    const s = initialState()
    const j = jobs({ clearanceDigest: jest.fn(async () => ({ flagged: 3, sent: 0, failed: 2 })) })
    await tick(s, j, new Date("2026-06-30T21:00:00Z"))
    expect(s.clearanceDigest.lastSuccessKey).toBeNull()
    await tick(s, j, new Date("2026-06-30T21:30:00Z"))
    expect(j.clearanceDigest).toHaveBeenCalledTimes(2)
    expect(s.clearanceDigest.lastSuccessKey).toBeNull()
  })

  it("runs due jobs and records their start", async () => {
    const s = initialState(); const j = jobs()
    await tick(s, j, NOW)
    expect(j.reminders).toHaveBeenCalledWith(NOW)
    expect(j.checkouts).toHaveBeenCalled()
    expect(j.celebrations).not.toHaveBeenCalled()
    expect(s.reminders.lastStart).toBe(NOW.getTime())
    expect(s.reminders.running).toBe(false)
  })

  it("isolates a throwing job and logs it without stopping the others", async () => {
    const s = initialState()
    const j = jobs({ reminders: jest.fn(async () => { throw new Error("db down") }) })
    await tick(s, j, NOW)
    expect(j.checkouts).toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"job":"reminders"'))
    expect(s.reminders.running).toBe(false)
  })

  it("records the success day so a daily job is not repeated", async () => {
    const s = initialState(); const j = jobs()
    const seven = new Date("2026-07-01T21:00:00Z") // 07:00 AEST
    await tick(s, j, seven)
    expect(s.celebrations.lastSuccessKey).toBe("2026-07-02")
    await tick(s, j, new Date("2026-07-01T22:00:00Z"))
    expect(j.celebrations).toHaveBeenCalledTimes(1)
  })

  it("does not record success for a failed daily job, so a later tick retries it", async () => {
    const s = initialState()
    const j = jobs({ celebrations: jest.fn(async () => { throw new Error("smtp") }) })
    await tick(s, j, new Date("2026-07-01T21:00:00Z"))
    expect(s.celebrations.lastSuccessKey).toBeNull()
  })

  it("treats a run that reports failed sends as unsuccessful, so they are retried", async () => {
    const s = initialState()
    const j = jobs({ celebrations: jest.fn(async () => ({ birthdays: { sent: 3, failed: 2 }, anniversaries: { sent: 0, failed: 0 } })) })
    await tick(s, j, new Date("2026-07-01T21:00:00Z"))
    expect(s.celebrations.lastSuccessKey).toBeNull()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"job":"celebrations"'))
  })

  it("treats a run with sends still in flight elsewhere as unsuccessful, so it is retried", async () => {
    const s = initialState()
    const j = jobs({ celebrations: jest.fn(async () => ({ birthdays: { sent: 0, skipped: 0, failed: 0, inFlight: 1 } })) })
    await tick(s, j, new Date("2026-07-01T21:00:00Z"))
    expect(s.celebrations.lastSuccessKey).toBeNull()
  })

  it("never rejects, even if scheduling itself throws", async () => {
    const s = initialState()
    const j = jobs()
    await expect(tick(s, j, new Date(NaN))).resolves.toBeUndefined()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"source":"scheduler"'))
  })

  it("a hung job does not block the other due jobs", async () => {
    const s = initialState()
    const j = jobs({ reminders: jest.fn(() => new Promise<never>(() => {})) })
    void tick(s, j, NOW)
    await Promise.resolve(); await Promise.resolve()
    expect(j.checkouts).toHaveBeenCalled()
    expect(s.checkouts.running).toBe(false)
  })

  it("never starts a job twice when ticks overlap", async () => {
    const s = initialState()
    let release!: () => void
    const slow = jest.fn(() => new Promise<void>((r) => { release = r }))
    const j = jobs({ reminders: slow })
    const first = tick(s, j, NOW)
    await tick(s, j, NOW)
    expect(slow).toHaveBeenCalledTimes(1)
    release(); await first
  })

  it("logs counts only", async () => {
    const s = initialState()
    const j = jobs({ reminders: jest.fn(async () => ({ eventsReminded: 2, note: "Alice" })) })
    await tick(s, j, NOW)
    const line = (console.log as jest.Mock).mock.calls.map((c) => c[0]).find((l: string) => l.includes('"job":"reminders"'))
    expect(line).toContain('"eventsReminded":2')
    expect(line).not.toContain("Alice")
  })
})

describe("job timeout", () => {
  afterEach(() => jest.useRealTimers())

  it("releases a job that never settles and logs a timeout", async () => {
    jest.useFakeTimers({ now: NOW })
    const s = initialState()
    const j = jobs({ reminders: jest.fn(() => new Promise<unknown>(() => {})) })
    const p = tick(s, j, NOW)
    expect(s.reminders.running).toBe(true)
    await jest.advanceTimersByTimeAsync(JOB_TIMEOUT_MS + 1)
    await p
    expect(s.reminders.running).toBe(false)
    expect(s.reminders.lastSuccessKey).toBeNull()
    const errs = (console.error as jest.Mock).mock.calls.map((c) => String(c[0]))
    expect(errs.filter((l) => l.includes("timed out"))).toHaveLength(1)
  })

  it("does not leave a pending timer after a job settles", async () => {
    jest.useFakeTimers({ now: NOW })
    await tick(initialState(), jobs(), NOW)
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe("startScheduler", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW })
    delete (globalThis as Record<string, unknown>).__parishcrmScheduler
  })
  afterEach(() => jest.useRealTimers())

  it("first ticks after 60 s, then every 5 min, and starts only once per process", async () => {
    const j = jobs()
    expect(startScheduler(j)).toBe(true)
    expect(startScheduler(j)).toBe(false)
    await jest.advanceTimersByTimeAsync(FIRST_TICK_MS - 1)
    expect(j.reminders).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(j.reminders).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(TICK_MS * 6) // 30 min later → due again
    expect(j.reminders).toHaveBeenCalledTimes(2)
  })

  it("registers a one-shot SIGTERM listener that stops further ticks", async () => {
    const once = jest.spyOn(process, "once").mockImplementation((() => process) as unknown as typeof process.once)
    try {
      const j = jobs()
      startScheduler(j)
      const call = once.mock.calls.find((c) => c[0] === "SIGTERM")
      expect(call).toBeDefined()
      ;(call![1] as () => void)()
      await jest.advanceTimersByTimeAsync(FIRST_TICK_MS)
      expect(j.reminders).not.toHaveBeenCalled()
    } finally {
      once.mockRestore()
      resetShutdownForTests()
    }
  })
})

describe("venue invoice job", () => {
  it("runs the venue invoice job on the 1st from 09:00 and records the month; in-flight keeps it open", async () => {
    const s = initialState()
    const j = jobs({ venueInvoice: jest.fn(async () => ({ sent: 0, notified: 0, failed: 0, inFlight: 1 })) })
    const at9 = new Date("2026-06-30T23:00:00Z") // 1 Jul 09:00 AEST
    await tick(s, j, at9)
    expect(j.venueInvoice).toHaveBeenCalledWith(at9)
    expect(s.venueInvoice.lastSuccessKey).toBeNull() // inFlight > 0 => retry
    j.venueInvoice = jest.fn(async () => ({ sent: 1, notified: 2, failed: 0, inFlight: 0 }))
    await tick(s, j, new Date("2026-06-30T23:30:00Z"))
    expect(s.venueInvoice.lastSuccessKey).toBe("2026-07")
  })
})

describe("feature-off jobs", () => {
  it("a feature-off skip is not the period's success, so the job runs once the feature is back on", async () => {
    const s = initialState()
    const off = jobs({ clearanceDigest: jest.fn(async () => ({ skipped: "feature off" })) })
    await tick(s, off, new Date("2026-06-30T21:00:00Z")) // Wed 2026-07-01 07:00 AEST
    expect(s.clearanceDigest.lastSuccessKey).toBeNull()
    const on = jobs()
    await tick(s, on, new Date("2026-06-30T21:30:00Z"))
    expect(on.clearanceDigest).toHaveBeenCalledTimes(1)
    expect(s.clearanceDigest.lastSuccessKey).toBe("2026-07")
  })
})

describe("feature-off skips and the attempt cap", () => {
  it("many skipped ticks don't use up the period's attempts", async () => {
    const s = initialState()
    const off = jobs({ clearanceDigest: jest.fn(async () => ({ skipped: "feature off" })) })
    // Four half-hourly skips on the 1st (more than the 3-attempt cap).
    for (const t of ["21:00", "21:30", "22:00", "22:30"]) await tick(s, off, new Date(`2026-06-30T${t}:00Z`))
    expect(off.clearanceDigest).toHaveBeenCalledTimes(4)
    const on = jobs()
    await tick(s, on, new Date("2026-06-30T23:00:00Z"))
    expect(on.clearanceDigest).toHaveBeenCalledTimes(1)
  })
})

describe("DEFAULT_JOBS feature gating", () => {
  afterEach(() => jest.resetModules())

  /** Loads DEFAULT_JOBS with every feature off and the sweeps mocked. */
  async function loadOff() {
    const sweeps = {
      runReminderSweep: jest.fn(),
      runRosterReminderSweep: jest.fn(async () => ({ rosterEmailsSent: 0, rosterEmailsFailed: 0 })),
      runCelebrationSweep: jest.fn(),
      runClearanceDigest: jest.fn(),
      sweepExpiredCheckouts: jest.fn(async () => ({ expired: 0 })),
      runGroupMessageSweep: jest.fn(async () => ({ sent: 0 })),
      runSsMessageSweep: jest.fn(async () => ({ sent: 0 })),
    }
    jest.doMock("@/lib/featureFlags", () => ({
      // Echo the key so each job's test can assert it is wired to the right feature.
      skipIfFeatureOff: jest.fn(async (key: string) => ({ skipped: "feature off", key })),
    }))
    jest.doMock("@/lib/reminderSweep", () => ({ runReminderSweep: sweeps.runReminderSweep }))
    jest.doMock("@/lib/rosterEmail", () => ({ runRosterReminderSweep: sweeps.runRosterReminderSweep }))
    jest.doMock("@/lib/celebrationSweep", () => ({ runCelebrationSweep: sweeps.runCelebrationSweep }))
    jest.doMock("@/lib/clearanceDigest", () => ({ runClearanceDigest: sweeps.runClearanceDigest }))
    jest.doMock("@/lib/checkoutSweep", () => ({ sweepExpiredCheckouts: sweeps.sweepExpiredCheckouts }))
    jest.doMock("@/lib/groupMessageDeliver", () => ({ runGroupMessageSweep: sweeps.runGroupMessageSweep }))
    jest.doMock("@/lib/sundaySchoolMessageDeliver", () => ({ runSsMessageSweep: sweeps.runSsMessageSweep }))
    const { DEFAULT_JOBS } = await import("@/lib/schedulerRunner")
    return { DEFAULT_JOBS, sweeps }
  }

  it("reminders always run the roster sweep and gate only the event sweep on the events feature", async () => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    expect(await DEFAULT_JOBS.reminders(NOW)).toEqual({
      roster: { rosterEmailsSent: 0, rosterEmailsFailed: 0 },
      events: { skipped: "feature off", key: "events" },
    })
    expect(sweeps.runRosterReminderSweep).toHaveBeenCalledWith(NOW)
    expect(sweeps.runReminderSweep).not.toHaveBeenCalled()
  })

  it("a roster sweep failure does not stop event reminders and is reported as failed", async () => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    sweeps.runRosterReminderSweep.mockRejectedValueOnce(new Error("db down"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const out = (await DEFAULT_JOBS.reminders(NOW)) as { roster: { rosterEmailsFailed: number }; events: unknown }
    expect(out.roster.rosterEmailsFailed).toBe(1)
    expect(out.events).toEqual({ skipped: "feature off", key: "events" })
    spy.mockRestore()
  })

  it.each([
    ["celebrations", "celebrations"],
    ["clearanceDigest", "clearances"],
  ] as const)("%s skips while the %s feature is off", async (name, key) => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    expect(await DEFAULT_JOBS[name](NOW)).toEqual({ skipped: "feature off", key })
    expect(sweeps.runReminderSweep).not.toHaveBeenCalled()
    expect(sweeps.runCelebrationSweep).not.toHaveBeenCalled()
    expect(sweeps.runClearanceDigest).not.toHaveBeenCalled()
  })

  it("checkouts are never gated (they settle in-flight payments)", async () => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    await DEFAULT_JOBS.checkouts(NOW)
    expect(sweeps.sweepExpiredCheckouts).toHaveBeenCalled()
  })

  it("groupMessages runs the delivery sweep (not gated)", async () => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    await DEFAULT_JOBS.groupMessages(NOW)
    expect(sweeps.runGroupMessageSweep).toHaveBeenCalledWith(NOW)
  })

  it("ssMessages runs the Sunday School delivery sweep (not gated)", async () => {
    const { DEFAULT_JOBS, sweeps } = await loadOff()
    await DEFAULT_JOBS.ssMessages(NOW)
    expect(sweeps.runSsMessageSweep).toHaveBeenCalledWith(NOW)
  })

  it("piiPurge runs the once-per-month purge even with every feature off (AUD-6-17)", async () => {
    const out = { registrations: null, membershipApplications: { applications: 0 }, sundaySchoolRegistrations: { registrations: 0 }, venueUsage: null }
    const runPiiPurgeOncePerMonth = jest.fn(async () => out)
    jest.doMock("@/lib/piiPurgeJob", () => ({ runPiiPurgeOncePerMonth }))
    const { DEFAULT_JOBS } = await loadOff()
    expect(await DEFAULT_JOBS.piiPurge(NOW)).toEqual(out)
    expect(runPiiPurgeOncePerMonth).toHaveBeenCalledWith(NOW)
  })
})

describe("shutdownScheduler (AUD-6-08)", () => {
  beforeEach(() => { jest.useRealTimers(); resetShutdownForTests() })
  afterEach(() => resetShutdownForTests())

  it("waits for a running job, then disconnects; later ticks start nothing", async () => {
    let finish!: () => void
    const slow = new Promise<void>((r) => { finish = r })
    const order: string[] = []
    const j = jobs({ reminders: jest.fn(async () => { await slow; order.push("job done"); return {} }) })
    const t = tick(initialState(), j, NOW)
    await Promise.resolve()
    const down = shutdownScheduler(async () => { order.push("disconnect") }, 5_000)
    finish()
    await Promise.all([t, down])
    expect(order).toEqual(["job done", "disconnect"])
    const j2 = jobs()
    await tick(initialState(), j2, NOW)
    expect(j2.reminders).not.toHaveBeenCalled()
  })

  it("gives up waiting after the grace period and still disconnects", async () => {
    jest.useFakeTimers({ now: NOW })
    try {
      const never = jobs({ reminders: jest.fn(() => new Promise<never>(() => {})) })
      void tick(initialState(), never, NOW)
      await Promise.resolve()
      const disconnect = jest.fn(async () => {})
      const down = shutdownScheduler(disconnect, 1_000)
      await jest.advanceTimersByTimeAsync(1_000)
      await down
      expect(disconnect).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("logs and survives a failing disconnect", async () => {
    await expect(shutdownScheduler(async () => { throw new Error("boom") }, 10)).resolves.toBeUndefined()
    expect((console.error as jest.Mock).mock.calls.map((c) => String(c[0])).some((l) => l.includes("disconnect failed"))).toBe(true)
  })
})

describe("holdExitForJobs (#1002)", () => {
  beforeEach(() => { jest.useRealTimers(); resetShutdownForTests() })
  afterEach(() => resetShutdownForTests())

  it("defers process.exit until the running job settles", async () => {
    let finish!: () => void
    const slow = new Promise<void>((r) => { finish = r })
    const exit = jest.fn()
    const proc = { exit } as unknown as { exit: (code?: number) => never }
    const t = tick(initialState(), jobs({ reminders: jest.fn(async () => { await slow; return {} }) }), NOW)
    await Promise.resolve()
    const down = holdExitForJobs(async () => {}, 5_000, proc)
    proc.exit(143)
    await Promise.resolve()
    expect(exit).not.toHaveBeenCalled()
    finish()
    await Promise.all([t, down])
    await new Promise((r) => setImmediate(r))
    expect(exit).toHaveBeenCalledWith(143)
  })

  it("lets exit through after the grace period when a job hangs", async () => {
    jest.useFakeTimers({ now: NOW })
    try {
      const exit = jest.fn()
      const proc = { exit } as unknown as { exit: (code?: number) => never }
      void tick(initialState(), jobs({ reminders: jest.fn(() => new Promise<never>(() => {})) }), NOW)
      await Promise.resolve()
      const down = holdExitForJobs(async () => {}, 1_000, proc)
      proc.exit(143)
      expect(exit).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1_000)
      await down
      await jest.advanceTimersByTimeAsync(0)
      expect(exit).toHaveBeenCalledWith(143)
    } finally {
      jest.useRealTimers()
    }
  })

  it("forwards a second exit call straight through while the first is deferred", async () => {
    let finish!: () => void
    const slow = new Promise<void>((r) => { finish = r })
    const exit = jest.fn()
    const proc = { exit } as unknown as { exit: (code?: number) => never }
    const t = tick(initialState(), jobs({ reminders: jest.fn(async () => { await slow; return {} }) }), NOW)
    await Promise.resolve()
    const down = holdExitForJobs(async () => {}, 5_000, proc)
    proc.exit(143)
    expect(exit).not.toHaveBeenCalled()
    proc.exit(1)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
    finish()
    await Promise.all([t, down])
    await new Promise((r) => setImmediate(r))
    expect(exit).toHaveBeenCalledWith(143)
  })

  it("leaves process.exit alone when no job is running", async () => {
    const exit = jest.fn()
    const proc = { exit } as unknown as { exit: (code?: number) => never }
    await holdExitForJobs(async () => {}, 10, proc)
    proc.exit(143)
    expect(exit).toHaveBeenCalledWith(143)
  })
})
