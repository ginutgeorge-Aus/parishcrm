/** @jest-environment node */
const collectTurnstileFeatureWarnings = jest.fn((_f: ReadonlySet<string>): string[] => [])
jest.mock("@/lib/envCheck", () => ({
  assertRequiredEnv: jest.fn(),
  collectEnvWarnings: jest.fn(() => []),
  collectTurnstileFeatureWarnings: (f: ReadonlySet<string>) => collectTurnstileFeatureWarnings(f),
  collectStripeOwnerEmailWarnings: (v: string | null | undefined) => collectStripeOwnerEmailWarnings(v),
}))
const collectStripeOwnerEmailWarnings = jest.fn((_v: string | null | undefined): string[] => [])
const findUnique = jest.fn(async (_a: unknown): Promise<{ value: string } | null> => null)
jest.mock("@/lib/prisma", () => ({ prisma: { appSetting: { findUnique: (a: unknown) => findUnique(a) } } }))
const readRawOverrides = jest.fn(async (): Promise<Record<string, boolean>> => ({}))
jest.mock("@/lib/featureFlags", () => ({ readRawOverrides: () => readRawOverrides() }))
jest.mock("@/lib/crypto", () => ({ assertKeyringHealthy: jest.fn() }))
const startScheduler = jest.fn()
jest.mock("@/lib/schedulerRunner", () => ({ startScheduler }))

import { register } from "@/instrumentation"

describe("register — in-app scheduler", () => {
  const saved = { ...process.env }
  beforeEach(() => {
    startScheduler.mockClear()
    process.env.NEXT_RUNTIME = "nodejs"
    delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
  })
  afterEach(() => { process.env = { ...saved } })

  it("starts the scheduler when IN_APP_CRON=true", async () => {
    process.env.IN_APP_CRON = "true"
    await register()
    expect(startScheduler).toHaveBeenCalledTimes(1)
  })

  it("does not start it when IN_APP_CRON=false", async () => {
    process.env.IN_APP_CRON = "false"
    await register()
    expect(startScheduler).not.toHaveBeenCalled()
  })

  it("does not start it outside the Node runtime", async () => {
    process.env.IN_APP_CRON = "true"
    process.env.NEXT_RUNTIME = "edge"
    await register()
    expect(startScheduler).not.toHaveBeenCalled()
  })
})

describe("register — Turnstile feature warning", () => {
  const saved = { ...process.env }
  let warn: jest.SpyInstance
  beforeEach(() => {
    process.env.NEXT_RUNTIME = "nodejs"
    process.env.IN_APP_CRON = "false"
    delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    collectTurnstileFeatureWarnings.mockReset().mockReturnValue([])
    readRawOverrides.mockReset().mockResolvedValue({})
    warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => { warn.mockRestore(); process.env = { ...saved } })
  const flush = () => new Promise((r) => setImmediate(r))

  it("logs the returned warning once as JSON", async () => {
    collectTurnstileFeatureWarnings.mockReturnValue(["no captcha"])
    await register()
    await flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(warn.mock.calls[0][0])).toEqual({ level: "warn", source: "env-check", message: "no captcha" })
  })

  it("applies stored overrides when resolving enabled features", async () => {
    readRawOverrides.mockResolvedValue({ events: false, memberships: false })
    await register()
    await flush()
    const enabled = collectTurnstileFeatureWarnings.mock.calls[0][0]
    expect(enabled.has("events")).toBe(false)
    expect(enabled.has("memberships")).toBe(false)
  })

  it("falls back to defaults and never throws when the settings read fails", async () => {
    readRawOverrides.mockRejectedValue(new Error("db down"))
    await expect(register()).resolves.toBeUndefined()
    await flush()
    const enabled = collectTurnstileFeatureWarnings.mock.calls[0][0]
    expect(enabled.has("events")).toBe(true)
    expect(enabled.has("memberships")).toBe(true)
  })
})

describe("register — Stripe owner email warning", () => {
  const saved = { ...process.env }
  let warn: jest.SpyInstance
  beforeEach(() => {
    process.env.NEXT_RUNTIME = "nodejs"
    process.env.IN_APP_CRON = "false"
    delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    collectStripeOwnerEmailWarnings.mockReset().mockReturnValue([])
    findUnique.mockReset().mockResolvedValue(null)
    warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => { warn.mockRestore(); process.env = { ...saved } })
  const flush = () => new Promise((r) => setImmediate(r))

  it("does not read the DB when Stripe is not configured", async () => {
    delete process.env.STRIPE_SECRET_KEY
    await register()
    await flush()
    expect(findUnique).not.toHaveBeenCalled()
    expect(collectStripeOwnerEmailWarnings).not.toHaveBeenCalled()
  })

  it("does not read the DB when the Stripe key is blank", async () => {
    process.env.STRIPE_SECRET_KEY = "   "
    await register()
    await flush()
    expect(findUnique).not.toHaveBeenCalled()
  })

  it("passes the stored owner email through and logs each warning as JSON", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    findUnique.mockResolvedValue({ value: "a@b.co" })
    collectStripeOwnerEmailWarnings.mockReturnValue(["owner email empty"])
    await register()
    await flush()
    expect(findUnique).toHaveBeenCalledWith({ where: { key: "ownerNotificationEmail" } })
    expect(collectStripeOwnerEmailWarnings).toHaveBeenCalledWith("a@b.co")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(warn.mock.calls[0][0])).toEqual({ level: "warn", source: "env-check", message: "owner email empty" })
  })

  it("passes undefined when the setting row is missing", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    await register()
    await flush()
    expect(collectStripeOwnerEmailWarnings).toHaveBeenCalledWith(undefined)
    expect(warn).not.toHaveBeenCalled()
  })

  it("stays silent and never throws when the DB read fails", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    findUnique.mockRejectedValue(new Error("db down"))
    await expect(register()).resolves.toBeUndefined()
    await flush()
    expect(warn).not.toHaveBeenCalled()
  })
})
