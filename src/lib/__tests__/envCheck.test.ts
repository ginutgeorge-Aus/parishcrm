/** @jest-environment node */
// currentKeyId() (imported by envCheck) loads the keyring and would throw
// without an ENCRYPTION_KEY; collectEnvWarnings never calls it, but the module
// import does pull it in, so stub the module.
jest.mock("@/lib/crypto", () => ({ currentKeyId: () => "k1" }))

import { collectEnvErrors, collectEnvWarnings, collectTurnstileFeatureWarnings, collectStripeOwnerEmailWarnings } from "@/lib/envCheck"
import type { FeatureKey } from "@/lib/features"

// AUD-7-14: the flag was removed, so it neither unlocks anything nor needs its own guard.
describe("E2E_ALLOW_TEST_OVERRIDES is inert", () => {
  const orig = process.env.E2E_ALLOW_TEST_OVERRIDES
  afterEach(() => {
    if (orig === undefined) delete process.env.E2E_ALLOW_TEST_OVERRIDES
    else process.env.E2E_ALLOW_TEST_OVERRIDES = orig
  })

  it("is not mentioned by any boot error or warning", () => {
    process.env.E2E_ALLOW_TEST_OVERRIDES = "true"
    const all = [...collectEnvErrors(), ...collectEnvWarnings()]
    expect(all.some((m) => m.includes("E2E_ALLOW_TEST_OVERRIDES"))).toBe(false)
  })
})

describe("collectEnvWarnings — Stripe test key in production (AUD-4-22)", () => {
  const orig = { key: process.env.STRIPE_SECRET_KEY, node: process.env.NODE_ENV, demo: process.env.DEMO_MODE }
  const has = () => collectEnvWarnings().some((w) => w.includes("is a test key"))
  const setNodeEnv = (v: string | undefined) =>
    Object.defineProperty(process.env, "NODE_ENV", { value: v, configurable: true })
  afterEach(() => {
    if (orig.key === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = orig.key
    setNodeEnv(orig.node)
    if (orig.demo === undefined) delete process.env.DEMO_MODE
    else process.env.DEMO_MODE = orig.demo
  })
  beforeEach(() => {
    delete process.env.DEMO_MODE
  })
  it("warns on sk_test_ under production", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    setNodeEnv("production")
    expect(has()).toBe(true)
  })
  it("does not warn for a live key or outside production", () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_x"
    setNodeEnv("production")
    expect(has()).toBe(false)
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    setNodeEnv("development")
    expect(has()).toBe(false)
  })
})

describe("collectEnvWarnings — CRON_SECRET", () => {
  const orig = process.env.CRON_SECRET

  afterEach(() => {
    if (orig === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = orig
  })

  it("warns when CRON_SECRET is unset", () => {
    delete process.env.CRON_SECRET
    const warnings = collectEnvWarnings()
    expect(warnings.some((w) => w.includes("CRON_SECRET is not set"))).toBe(true)
  })

  it("does not warn when CRON_SECRET is set", () => {
    process.env.CRON_SECRET = "s3cret"
    const warnings = collectEnvWarnings()
    expect(warnings.some((w) => w.includes("CRON_SECRET"))).toBe(false)
  })
})

describe("collectEnvWarnings — Stripe webhook secret", () => {
  const origKey = process.env.STRIPE_SECRET_KEY
  const origWh = process.env.STRIPE_WEBHOOK_SECRET
  const has = () => collectEnvWarnings().some((w) => w.includes("STRIPE_WEBHOOK_SECRET"))

  afterEach(() => {
    if (origKey === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = origKey
    if (origWh === undefined) delete process.env.STRIPE_WEBHOOK_SECRET
    else process.env.STRIPE_WEBHOOK_SECRET = origWh
  })

  it("warns when the secret key is set but the webhook secret is unset", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    delete process.env.STRIPE_WEBHOOK_SECRET
    expect(has()).toBe(true)
  })

  it("warns when the webhook secret is blank", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    process.env.STRIPE_WEBHOOK_SECRET = "  "
    expect(has()).toBe(true)
  })

  it("does not warn when both are set", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_x"
    expect(has()).toBe(false)
  })

  it("does not warn when Stripe is not configured", () => {
    delete process.env.STRIPE_SECRET_KEY
    delete process.env.STRIPE_WEBHOOK_SECRET
    expect(has()).toBe(false)
  })
})

describe("collectEnvErrors — regional config validation", () => {
  const orig = process.env.APP_FY_START_MONTH
  afterEach(() => {
    if (orig === undefined) delete process.env.APP_FY_START_MONTH
    else process.env.APP_FY_START_MONTH = orig
    jest.resetModules()
  })

  it("reports an invalid APP_FY_START_MONTH", () => {
    process.env.APP_FY_START_MONTH = "13"
    jest.resetModules()
    const { collectEnvErrors: fresh } = require("@/lib/envCheck")
    expect(fresh().some((e: string) => /FY_START_MONTH/.test(e))).toBe(true)
  })

  it("does not report when APP_FY_START_MONTH is unset (default)", () => {
    delete process.env.APP_FY_START_MONTH
    jest.resetModules()
    const { collectEnvErrors: fresh } = require("@/lib/envCheck")
    expect(fresh().some((e: string) => /FY_START_MONTH/.test(e))).toBe(false)
  })
})

describe("collectEnvWarnings — Turnstile key pairing", () => {
  const orig = { secret: process.env.TURNSTILE_SECRET_KEY, site: process.env.TURNSTILE_SITE_KEY }

  afterEach(() => {
    for (const [k, v] of [["TURNSTILE_SECRET_KEY", orig.secret], ["TURNSTILE_SITE_KEY", orig.site]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it("warns when the secret is set but the site key is not (server demands a token no widget can produce)", () => {
    process.env.TURNSTILE_SECRET_KEY = "secret"
    delete process.env.TURNSTILE_SITE_KEY
    expect(collectEnvWarnings().some((w) => w.includes("TURNSTILE_SITE_KEY is not set"))).toBe(true)
  })

  it("accepts the deprecated NEXT_PUBLIC_TURNSTILE_SITE_KEY as the site key", () => {
    process.env.TURNSTILE_SECRET_KEY = "secret"
    delete process.env.TURNSTILE_SITE_KEY
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "legacy"
    try {
      expect(collectEnvWarnings().some((w) => w.includes("TURNSTILE"))).toBe(false)
    } finally {
      delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    }
  })

  it("does not warn when both or neither are set", () => {
    process.env.TURNSTILE_SECRET_KEY = "secret"
    process.env.TURNSTILE_SITE_KEY = "site"
    expect(collectEnvWarnings().some((w) => w.includes("TURNSTILE"))).toBe(false)
    delete process.env.TURNSTILE_SECRET_KEY
    delete process.env.TURNSTILE_SITE_KEY
    // Neither set: no key-pairing warning (the AUD-2-03 "no CAPTCHA" one is separate).
    expect(collectEnvWarnings().some((w) => w.includes("is set but TURNSTILE_SITE_KEY"))).toBe(false)
  })

  it("AUD-2-03: feature-aware CAPTCHA warning", () => {
    const env = process.env as Record<string, string | undefined>
    const origEnv = { node: env.NODE_ENV, demo: env.DEMO_MODE, secret: env.TURNSTILE_SECRET_KEY }
    const both = new Set<FeatureKey>(["events", "memberships"])
    try {
      env.NODE_ENV = "production"
      delete env.DEMO_MODE
      delete env.TURNSTILE_SECRET_KEY
      const w = collectTurnstileFeatureWarnings(both)
      expect(w).toHaveLength(1)
      expect(w[0]).toContain("public event registration and the public membership form have no CAPTCHA")
      expect(collectTurnstileFeatureWarnings(new Set<FeatureKey>(["events"]))[0]).toContain("registration has no CAPTCHA")
      // presence check matches isTurnstileEnabled(): a whitespace-only value counts as configured
      env.TURNSTILE_SECRET_KEY = "   "
      expect(collectTurnstileFeatureWarnings(both)).toEqual([])
      delete env.TURNSTILE_SECRET_KEY
      expect(collectTurnstileFeatureWarnings(new Set<FeatureKey>(["memberships"]))[0]).toContain("membership form")
      expect(collectTurnstileFeatureWarnings(new Set<FeatureKey>(["events"]))[0]).not.toContain("membership")
      // features off: silent
      expect(collectTurnstileFeatureWarnings(new Set<FeatureKey>(["accounting"]))).toEqual([])
      // demo: silent
      env.DEMO_MODE = "true"
      expect(collectTurnstileFeatureWarnings(both)).toEqual([])
      delete env.DEMO_MODE
      // Turnstile on: silent
      env.TURNSTILE_SECRET_KEY = "secret"
      expect(collectTurnstileFeatureWarnings(both)).toEqual([])
      // non-production: silent
      delete env.TURNSTILE_SECRET_KEY
      env.NODE_ENV = "development"
      expect(collectTurnstileFeatureWarnings(both)).toEqual([])
    } finally {
      for (const [k, v] of [["NODE_ENV", origEnv.node], ["DEMO_MODE", origEnv.demo], ["TURNSTILE_SECRET_KEY", origEnv.secret]] as const) {
        if (v === undefined) delete env[k]
        else env[k] = v
      }
    }
  })
})

describe("collectEnvWarnings — in-app scheduler", () => {
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })

  it("does not warn about CRON_SECRET when the in-app scheduler is on", () => {
    delete process.env.CRON_SECRET
    process.env.IN_APP_CRON = "true"
    expect(collectEnvWarnings().some((w) => w.startsWith("CRON_SECRET"))).toBe(false)
  })

  it("warns when the scheduler is on with more than one replica", () => {
    process.env.IN_APP_CRON = "true"
    process.env.CONTAINER_APP_REPLICA_COUNT = "2"
    expect(collectEnvWarnings().some((w) => w.includes("IN_APP_CRON"))).toBe(true)
  })
})

describe("collectEnvWarnings — CLIENT_IP_HEADER", () => {
  const orig = process.env.CLIENT_IP_HEADER
  afterEach(() => {
    if (orig === undefined) delete process.env.CLIENT_IP_HEADER
    else process.env.CLIENT_IP_HEADER = orig
  })
  const ipWarnings = () => collectEnvWarnings().filter((w) => w.startsWith("CLIENT_IP_HEADER"))

  it("does not warn when unset or a valid name", () => {
    delete process.env.CLIENT_IP_HEADER
    expect(ipWarnings()).toEqual([])
    process.env.CLIENT_IP_HEADER = "cf-connecting-ip"
    expect(ipWarnings()).toEqual([])
  })
  it("warns on an illegal header name", () => {
    process.env.CLIENT_IP_HEADER = "cf connecting ip"
    expect(ipWarnings()).toEqual([expect.stringContaining("not a valid HTTP header name")])
  })
  it("warns on spoofable headers", () => {
    for (const n of ["X-Forwarded-For", "forwarded", "x-original-forwarded-for"]) {
      process.env.CLIENT_IP_HEADER = n
      expect(ipWarnings()).toEqual([expect.stringContaining("client-controlled or append-list header")])
    }
  })
  it("warns (but still honours) a passthrough-prone header like x-real-ip", () => {
    process.env.CLIENT_IP_HEADER = " X-Real-IP "
    expect(ipWarnings()).toEqual([expect.stringContaining("outermost proxy overwrites it")])
  })
  it("warns for x-envoy-external-address and x-azure-socketip (not guaranteed overwritten)", () => {
    for (const n of ["x-envoy-external-address", "x-azure-socketip"]) {
      process.env.CLIENT_IP_HEADER = n
      expect(ipWarnings()).toEqual([expect.stringContaining("outermost proxy overwrites it")])
    }
  })
  it("warns for a custom header name so a typo'd or never-sent name is caught at boot", () => {
    for (const n of ["x-my-proxy-ip", "cf-conecting-ip"]) {
      process.env.CLIENT_IP_HEADER = n
      expect(ipWarnings()).toEqual([expect.stringContaining("not a known proxy header")])
    }
  })
  it("does not warn for an allowlisted CDN header", () => {
    process.env.CLIENT_IP_HEADER = "cf-connecting-ip"
    expect(ipWarnings()).toEqual([])
  })
})

describe("collectStripeOwnerEmailWarnings (row 73)", () => {
  const orig = { key: process.env.STRIPE_SECRET_KEY, demo: process.env.DEMO_MODE }
  afterEach(() => {
    for (const [k, v] of [["STRIPE_SECRET_KEY", orig.key], ["DEMO_MODE", orig.demo]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it("warns only when Stripe is on and the owner email is empty", () => {
    delete process.env.DEMO_MODE
    process.env.STRIPE_SECRET_KEY = "sk_live_x"
    expect(collectStripeOwnerEmailWarnings(null)).toHaveLength(1)
    expect(collectStripeOwnerEmailWarnings("  ")).toHaveLength(1)
    expect(collectStripeOwnerEmailWarnings("a@b.co")).toEqual([])
    delete process.env.STRIPE_SECRET_KEY
    expect(collectStripeOwnerEmailWarnings(null)).toEqual([])
  })

  it("is silent in demo mode", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"
    process.env.DEMO_MODE = "true"
    expect(collectStripeOwnerEmailWarnings(null)).toEqual([])
  })
})
