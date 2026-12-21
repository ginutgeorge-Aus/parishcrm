/** @jest-environment node */
import { dueJobs, initialState, recordStart, schedulerEnabled, successKey, type SchedulerState } from "@/lib/scheduler"

const DIGEST = { GITHUB_TOKEN: "t", GITHUB_REPO: "o/r", ERROR_DIGEST: "true" }
// Thu 2026-07-02 in AEST (UTC+10)
const at = (sydHour: number, min = 0) => new Date(Date.UTC(2026, 6, 1, sydHour + 14, min))
const MIN = 60_000

/** Build a scheduler state with `patch` merged over fresh per-job state. */
function state(patch: Partial<Record<keyof SchedulerState, Partial<SchedulerState["reminders"]>>> = {}): SchedulerState {
  const s = initialState()
  // `at()` is 2 July, inside the clearance digest's 1st-7th catch-up window, so
  // default it to already-sent unless a test patches clearanceDigest.
  if (!("clearanceDigest" in patch)) s.clearanceDigest.lastSuccessKey = "2026-07"
  // Same for the venue invoice job (1st-7th window).
  if (!("venueInvoice" in patch)) s.venueInvoice.lastSuccessKey = "2026-07"
  // Interval job: park it (never due) so each test's expectations stay about the job under test.
  if (!("groupMessages" in patch)) s.groupMessages.lastStart = Infinity
  // Daily retention purge: always due on a fresh state, so park it unless a test patches it.
  if (!("telemetryPurge" in patch)) s.telemetryPurge.lastStart = Infinity
  // Monthly PII purge: open all month, so park it the same way.
  if (!("piiPurge" in patch)) s.piiPurge.lastStart = Infinity
  if (!("ssMessages" in patch)) s.ssMessages.lastStart = Infinity
  for (const [k, v] of Object.entries(patch)) Object.assign(s[k as keyof SchedulerState], v)
  return s
}

describe("dueJobs — reminders/checkouts", () => {
  it("are due on the first tick", () => {
    expect(dueJobs(at(3), state(), {})).toEqual(["reminders", "checkouts"])
  })
  it("are not due within 30 min of their last start", () => {
    const s = state({ reminders: { lastStart: at(3).getTime() }, checkouts: { lastStart: at(3).getTime() } })
    expect(dueJobs(at(3, 29), s, {})).toEqual([])
  })
  it("are due again at 30 min", () => {
    const s = state({ reminders: { lastStart: at(3).getTime() }, checkouts: { lastStart: at(3).getTime() } })
    expect(dueJobs(at(3, 30), s, {})).toEqual(["reminders", "checkouts"])
  })
  it("skips a job that is still running", () => {
    expect(dueJobs(at(3), state({ reminders: { running: true } }), {})).toEqual(["checkouts"])
  })
})

describe("dueJobs — celebrations", () => {
  const quiet = { reminders: { running: true }, checkouts: { running: true } }
  it("is not due before 07:00 Sydney", () => {
    expect(dueJobs(at(6, 55), state(quiet), {})).toEqual([])
  })
  it("is due from 07:00 Sydney until it succeeds that day", () => {
    expect(dueJobs(at(7), state(quiet), {})).toEqual(["celebrations"])
    expect(dueJobs(at(15), state(quiet), {})).toEqual(["celebrations"])
  })
  it("is not due again the same Sydney day after a success", () => {
    expect(dueJobs(at(9), state({ ...quiet, celebrations: { lastSuccessKey: "2026-07-02" } }), {})).toEqual([])
  })
  it("backs off 30 min after an unsuccessful attempt", () => {
    const s = state({ ...quiet, celebrations: { lastStart: at(7).getTime() } })
    expect(dueJobs(new Date(at(7).getTime() + 29 * MIN), s, {})).toEqual([])
    expect(dueJobs(new Date(at(7).getTime() + 30 * MIN), s, {})).toEqual(["celebrations"])
  })
  it("gives up for the day after 3 unsuccessful attempts (a permanently bad address must not retry all day)", () => {
    const s = state(quiet)
    let t = at(7).getTime()
    for (let i = 0; i < 3; i++) {
      expect(dueJobs(new Date(t), s, {})).toEqual(["celebrations"])
      recordStart("celebrations", s, new Date(t))
      t += 30 * MIN
    }
    expect(dueJobs(new Date(t), s, {})).toEqual([])
    // next Sydney day the budget resets
    expect(dueJobs(new Date(at(7).getTime() + 24 * 60 * MIN), s, {})).toEqual(["celebrations"])
  })
  it("uses Sydney time under daylight saving (AEDT, UTC+11)", () => {
    // 2027-01-07 19:59 UTC = 06:59 AEDT; 20:00 UTC = 07:00 AEDT
    expect(dueJobs(new Date("2027-01-07T19:59:00Z"), state(quiet), {})).toEqual([])
    expect(dueJobs(new Date("2027-01-07T20:00:00Z"), state(quiet), {})).toEqual(["celebrations"])
  })
})

describe("dueJobs — errorDigest", () => {
  const quiet = { reminders: { running: true }, checkouts: { running: true }, celebrations: { running: true } }
  // Mon 2026-07-06 Sydney hour h (AEST)
  const mon = (h: number) => new Date(Date.UTC(2026, 6, 5, h + 14))
  it("is skipped unless ERROR_DIGEST=true (GITHUB_TOKEN alone is the feedback widget)", () => {
    expect(dueJobs(mon(10), state(quiet), { GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" })).toEqual([])
  })
  it("is skipped without GitHub config even when opted in", () => {
    expect(dueJobs(mon(10), state(quiet), { ERROR_DIGEST: "true" })).toEqual([])
  })
  it("is not due on Monday before 09:00 Sydney", () => {
    expect(dueJobs(mon(8), state(quiet), DIGEST)).toEqual([])
  })
  it("is due on Monday from 09:00 Sydney", () => {
    expect(dueJobs(mon(9), state(quiet), DIGEST)).toEqual(["errorDigest"])
  })
  it("is due later in the week if it has not succeeded this week", () => {
    expect(dueJobs(at(3), state(quiet), DIGEST)).toEqual(["errorDigest"])
  })
  it("is not due again the same week after a success", () => {
    expect(dueJobs(at(3), state({ ...quiet, errorDigest: { lastSuccessKey: "2026-06-29" } }), DIGEST)).toEqual([])
  })
})

describe("dueJobs — clearanceDigest (monthly)", () => {
  const quiet = { reminders: { running: true }, checkouts: { running: true }, celebrations: { running: true }, clearanceDigest: {} }
  // Wed 2026-07-01 Sydney (AEST, UTC+10): 07:00 = 2026-06-30T21:00Z
  const FIRST_0700 = new Date("2026-06-30T21:00:00Z")
  const MIN = 60_000
  const ON = { CLEARANCE_DIGEST: "true" }
  it("is not due before 07:00 Sydney on the 1st", () => {
    expect(dueJobs(new Date("2026-06-30T20:59:00Z"), state(quiet), ON)).toEqual([])
  })
  it("is due from 07:00 Sydney on the 1st, all day, until it succeeds", () => {
    expect(dueJobs(FIRST_0700, state(quiet), ON)).toEqual(["clearanceDigest"])
    expect(dueJobs(new Date("2026-07-01T13:59:00Z"), state(quiet), ON)).toEqual(["clearanceDigest"]) // 23:59 AEST
  })
  it("stays due through the 7th so an outage on the 1st catches up", () => {
    expect(dueJobs(new Date("2026-07-01T21:00:00Z"), state(quiet), ON)).toEqual(["clearanceDigest"]) // 2 Jul 07:00
    expect(dueJobs(new Date("2026-07-07T13:59:00Z"), state(quiet), ON)).toEqual(["clearanceDigest"]) // 7 Jul 23:59
  })
  it("is not due from the 8th to month end", () => {
    expect(dueJobs(new Date("2026-07-07T14:00:00Z"), state(quiet), ON)).toEqual([]) // 8 Jul 00:00
    expect(dueJobs(new Date("2026-06-29T21:00:00Z"), state(quiet), ON)).toEqual([]) // 30 Jun 07:00
  })
  it("is not due again that month after a success", () => {
    expect(dueJobs(FIRST_0700, state({ ...quiet, clearanceDigest: { lastSuccessKey: "2026-07" } }), ON)).toEqual([])
  })
  it("is due again next month (new key)", () => {
    // Sat 2026-08-01 07:00 AEST = 2026-07-31T21:00Z
    expect(dueJobs(new Date("2026-07-31T21:00:00Z"), state({ ...quiet, clearanceDigest: { lastSuccessKey: "2026-07" } }), ON)).toEqual(["clearanceDigest"])
  })
  it("backs off 30 min after an unsuccessful attempt and gives up after 3 (same cap as celebrations)", () => {
    const s = state(quiet)
    let t = FIRST_0700.getTime()
    for (let i = 0; i < 3; i++) {
      expect(dueJobs(new Date(t), s, ON)).toEqual(["clearanceDigest"])
      recordStart("clearanceDigest", s, new Date(t))
      expect(dueJobs(new Date(t + 29 * MIN), s, ON)).toEqual([])
      t += 30 * MIN
    }
    expect(dueJobs(new Date(t), s, ON)).toEqual([])
  })
  it("uses Sydney time under daylight saving (AEDT, UTC+11): 1 Nov 2026", () => {
    expect(dueJobs(new Date("2026-10-31T19:59:00Z"), state(quiet), ON)).toEqual([]) // 06:59 AEDT
    expect(dueJobs(new Date("2026-10-31T20:00:00Z"), state(quiet), ON)).toEqual(["clearanceDigest"]) // 07:00 AEDT
  })
  it("rolls over on 1 Jan at Sydney time, not UTC", () => {
    // 2026-12-31T20:00Z = Fri 2027-01-01 07:00 AEDT
    expect(dueJobs(new Date("2026-12-31T20:00:00Z"), state(quiet), ON)).toEqual(["clearanceDigest"])
    expect(successKey("clearanceDigest", new Date("2026-12-31T20:00:00Z"))).toBe("2027-01")
  })
  it("does not need ERROR_DIGEST or GitHub config", () => {
    expect(dueJobs(FIRST_0700, state(quiet), { ...ON, ERROR_DIGEST: "false" })).toEqual(["clearanceDigest"])
  })
  it("is on by default; only CLEARANCE_DIGEST=false opts out (AUD-5-36)", () => {
    expect(dueJobs(FIRST_0700, state(quiet), {})).toEqual(["clearanceDigest"])
    expect(dueJobs(FIRST_0700, state(quiet), { CLEARANCE_DIGEST: "1" })).toEqual(["clearanceDigest"])
    expect(dueJobs(FIRST_0700, state(quiet), { CLEARANCE_DIGEST: "false" })).toEqual([])
  })
  it("3 failures on the 1st stop it that day but it is due again on the 2nd", () => {
    const s = state(quiet)
    let t = FIRST_0700.getTime()
    for (let i = 0; i < 3; i++) { recordStart("clearanceDigest", s, new Date(t)); t += 30 * MIN }
    expect(dueJobs(new Date(t), s, ON)).toEqual([]) // 1st, 08:30 AEST: budget spent
    expect(dueJobs(new Date("2026-07-01T13:59:00Z"), s, ON)).toEqual([]) // 1st 23:59
    expect(dueJobs(new Date("2026-07-01T21:00:00Z"), s, ON)).toEqual(["clearanceDigest"]) // 2nd 07:00
    recordStart("clearanceDigest", s, new Date("2026-07-01T21:00:00Z"))
    expect(s.clearanceDigest.attempts).toEqual({ key: "2026-07-02", count: 1 })
  })
  it("a success on the 1st keeps it quiet on the 2nd (success is per month)", () => {
    const s = state(quiet)
    recordStart("clearanceDigest", s, FIRST_0700)
    s.clearanceDigest.lastSuccessKey = successKey("clearanceDigest", FIRST_0700)
    expect(dueJobs(new Date("2026-07-01T21:00:00Z"), s, ON)).toEqual([])
  })
})

describe("successKey", () => {
  it("is the Sydney day for celebrations and the Sydney week for the digest", () => {
    expect(successKey("celebrations", at(9))).toBe("2026-07-02")
    expect(successKey("errorDigest", at(9))).toBe("2026-06-29")
    expect(successKey("clearanceDigest", at(9))).toBe("2026-07")
  })
  it("is null for interval jobs", () => {
    expect(successKey("reminders", at(9))).toBeNull()
  })
})

describe("schedulerEnabled", () => {
  it.each([
    [{ IN_APP_CRON: "true", NODE_ENV: "development" }, true],
    [{ IN_APP_CRON: "false", NODE_ENV: "production" }, false],
    [{ NODE_ENV: "production" }, true],
    [{ NODE_ENV: "development" }, false],
    [{ NODE_ENV: "test" }, false],
  ])("%j → %s", (env, expected) => {
    expect(schedulerEnabled(env)).toBe(expected)
  })
})

describe("dueJobs — venue invoice (monthly, Sydney 1st-7th from 09:00)", () => {
  // Sydney 1 Jul 2026 at h:m (AEST = UTC+10, so 09:00 is 30 Jun 23:00 UTC)
  const first = (h: number, m = 0) => new Date(Date.UTC(2026, 5, 30, 14 + h, m))
  const quiet = { reminders: { running: true }, checkouts: { running: true }, celebrations: { running: true }, clearanceDigest: { running: true } }
  const open = { venueInvoice: { lastSuccessKey: null }, ...quiet }
  it("is not due before 09:00 on the 1st", () => {
    expect(dueJobs(first(8, 55), state(open), {})).toEqual([])
  })
  it("is due from 09:00 on the 1st", () => {
    expect(dueJobs(first(9), state(open), {})).toEqual(["venueInvoice"])
  })
  it("is due on the 2nd at 09:00 when the month is not done, but not at 08:55", () => {
    expect(dueJobs(new Date(Date.UTC(2026, 6, 1, 23, 0)), state(open), {})).toEqual(["venueInvoice"]) // 2 Jul 09:00 AEST
    expect(dueJobs(new Date(Date.UTC(2026, 6, 1, 22, 55)), state(open), {})).toEqual([]) // 2 Jul 08:55 AEST
  })
  it("is not due on the 8th", () => {
    expect(dueJobs(new Date(Date.UTC(2026, 6, 7, 23, 0)), state(open), {})).toEqual([]) // 8 Jul 09:00 AEST
  })
  it("is not due again after a success this Sydney month, but is next month", () => {
    expect(dueJobs(first(10), state({ ...quiet, venueInvoice: { lastSuccessKey: "2026-07" } }), {})).toEqual([])
    expect(successKey("venueInvoice", first(10))).toBe("2026-07")
  })
  it("retries 30 min apart and stops after 3 attempts that day", () => {
    const s = state(open)
    let t = first(9).getTime()
    for (let i = 0; i < 3; i++) {
      expect(dueJobs(new Date(t), s, {})).toEqual(["venueInvoice"])
      recordStart("venueInvoice", s, new Date(t))
      t += 30 * MIN
    }
    expect(dueJobs(new Date(t), s, {})).toEqual([])
    // Fresh budget at 09:00 the next Sydney day.
    expect(dueJobs(new Date(first(9).getTime() + 24 * 60 * MIN), s, {})).toEqual(["venueInvoice"])
  })
})

describe("dueJobs — ssMessages", () => {
  it("is an interval job: due every 30 minutes, no window", () => {
    expect(dueJobs(at(3), state({ ssMessages: {} }), {})).toContain("ssMessages")
    const s = state({ ssMessages: { lastStart: at(3).getTime() } })
    expect(dueJobs(at(3, 29), s, {})).not.toContain("ssMessages")
    expect(dueJobs(at(3, 30), s, {})).toContain("ssMessages")
  })
})

describe("dueJobs — groupMessages", () => {
  it("is an interval job: due on the first tick, then every 30 min", () => {
    expect(dueJobs(at(3), state({ groupMessages: {} }), {})).toContain("groupMessages")
    const s = state({ groupMessages: { lastStart: at(3).getTime() } })
    expect(dueJobs(at(3, 29), s, {})).not.toContain("groupMessages")
    expect(dueJobs(at(3, 30), s, {})).toContain("groupMessages")
  })
})

describe("dueJobs — telemetryPurge", () => {
  it("is due with no env flags set (does not depend on ERROR_DIGEST)", () => {
    expect(dueJobs(at(3), state({ telemetryPurge: {} }), {})).toContain("telemetryPurge")
  })
  it("runs once per Sydney day: not due after success the same day, due the next", () => {
    const s = state({ telemetryPurge: { lastSuccessKey: successKey("telemetryPurge", at(3)) } })
    s.telemetryPurge.lastStart = at(3).getTime()
    expect(dueJobs(at(5), s, {})).not.toContain("telemetryPurge")
    const next = new Date(at(3).getTime() + 24 * 60 * MIN)
    expect(dueJobs(next, s, {})).toContain("telemetryPurge")
  })
})

describe("dueJobs — piiPurge (monthly, AUD-6-17)", () => {
  it("is due with no env flags set, at any Sydney hour", () => {
    expect(dueJobs(at(0), state({ piiPurge: {} }), {})).toContain("piiPurge")
    expect(dueJobs(at(23), state({ piiPurge: {} }), {})).toContain("piiPurge")
  })
  it("is never due with PII_PURGE=false (opt-out)", () => {
    expect(dueJobs(at(3), state({ piiPurge: {} }), { PII_PURGE: "false" })).not.toContain("piiPurge")
  })
  it("keys success by Sydney month, not UTC month", () => {
    // 2026-07-31T14:30Z is 1 Aug 00:30 AEST.
    expect(successKey("piiPurge", new Date("2026-07-31T14:30:00Z"))).toBe("2026-08")
  })
  it("runs once per Sydney month: not due later the same month, due again next month", () => {
    const s = state({ piiPurge: { lastSuccessKey: "2026-07" } })
    s.piiPurge.lastStart = at(3).getTime()
    expect(dueJobs(new Date("2026-07-20T00:00:00Z"), s, {})).not.toContain("piiPurge")
    expect(dueJobs(new Date("2026-07-31T14:30:00Z"), s, {})).toContain("piiPurge") // 1 Aug 00:30 AEST
  })
  it("caps attempts at 3 per Sydney day, then retries the next day", () => {
    const s = state({ piiPurge: {} })
    for (let i = 0; i < 3; i++) recordStart("piiPurge", s, at(3, i))
    expect(dueJobs(at(5), s, {})).not.toContain("piiPurge")
    expect(dueJobs(new Date(at(5).getTime() + 24 * 60 * MIN), s, {})).toContain("piiPurge")
  })
})
