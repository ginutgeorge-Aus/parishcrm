import { config as loadEnv } from "dotenv"
import fs from "node:fs"
import path from "node:path"
import { chromium, type BrowserContext, type Page } from "@playwright/test"
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../../src/lib/generated/prisma/client"
import {
  TRUSTED_DEVICE_COOKIE,
  generateDeviceToken,
  hashDeviceToken,
} from "../../src/lib/trustedDevice"

// .env.local carries AUTH_SECRET / DATABASE_URL for the local perf DB; .env fills the rest.
// override: run-local.sh sources .env.local over the shell, so the server's AUTH_SECRET is the
// file's. Match it here or the trusted-device hash differs and login() waits on an OTP.
loadEnv({ path: ".env.local", quiet: true, override: true })
loadEnv({ quiet: true })

// perf baseline — drive the running app with a real browser and capture
// navigation timing + Largest Contentful Paint per key route. No new deps
// (Playwright already installed); replaces the Lighthouse idea in the ticket.
//
// Prereq: scripts/perf/run-local.sh (seeds the LOCAL DB, builds, starts the
// production server with query logging), then in another shell:
//   npx tsx scripts/perf/measure.ts
//
// The production build always asks for the email code (DISABLE_OTP is dev-only and
// there is no test override, AUD-7-14). So the script signs in the way a returning
// user does: it trusts this browser for the seeded admin (a TrustedDevice row plus
// the matching trusted_device cookie), and the password step then skips the code.
// Writes to the DB, so it refuses any non-local DATABASE_URL.

const BASE_URL = process.env.PERF_BASE_URL ?? "http://localhost:3000"
const OUT = process.env.PERF_ROUTES_OUT ?? "scratchpad/perf/routes.json"

const ROUTES = [
  { name: "dashboard", path: "/", auth: true },
  { name: "transactions", path: "/accounting/transactions", auth: true },
  { name: "public-register", path: "/e/perf-event", auth: false },
  { name: "membership", path: "/membership", auth: false },
] as const

/**
 * Refuses to run against anything but a local database, since trustBrowser writes to it.
 * @param url the DATABASE_URL in use
 */
function assertLocalDb(url: string | undefined): asserts url is string {
  if (!url) throw new Error("DATABASE_URL is required")
  const host = new URL(url).hostname
  if (host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(`Refusing to write a trusted device: DATABASE_URL host "${host}" is not local. This script is dev-only.`)
  }
}

/**
 * Marks the browser context as a trusted device for the seeded admin, so the production
 * login skips the email code exactly as it would for a returning user.
 * @param context the Playwright context the measured pages run in
 */
async function trustBrowser(context: BrowserContext): Promise<void> {
  assertLocalDb(process.env.DATABASE_URL)
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) })
  try {
    const admin = await prisma.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true } })
    if (!admin) throw new Error("admin@example.com not found — run the demo seed first (run-local.sh does)")
    const token = generateDeviceToken()
    await prisma.trustedDevice.create({
      data: { userId: admin.id, tokenHash: hashDeviceToken(token), label: "perf measure.ts", expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    })
    await context.addCookies([{ name: TRUSTED_DEVICE_COOKIE, value: token, url: BASE_URL, httpOnly: true, sameSite: "Lax" }])
  } finally {
    await prisma.$disconnect()
  }
}

async function login(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/login`)
  await page.getByLabel(/email/i).fill("admin@example.com")
  await page.getByLabel(/password/i).fill("admin123")
  await page.getByRole("button", { name: /sign in/i }).click()
  await page.waitForURL(`${BASE_URL}/`, { timeout: 15_000 })
}

// Collected in the page: nav timing (DCL, load, TTFB) + buffered LCP.
async function measure(page: Page, url: string) {
  await page.goto(url, { waitUntil: "load" })
  return page.evaluate(async () => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming
    const lcp = await new Promise<number>((resolve) => {
      let last = 0
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) last = e.startTime
      })
      obs.observe({ type: "largest-contentful-paint", buffered: true })
      // LCP finalises on interaction/idle; sample after a short settle.
      setTimeout(() => {
        obs.disconnect()
        resolve(Math.round(last))
      }, 1_000)
    })
    return {
      ttfbMs: Math.round(nav.responseStart),
      domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
      loadMs: Math.round(nav.loadEventEnd),
      lcpMs: lcp,
    }
  })
}

async function main() {
  const browser = await chromium.launch()
  const context = await browser.newContext()
  await trustBrowser(context)
  const page = await context.newPage()
  await login(page)

  const results = []
  for (const route of ROUTES) {
    const metrics = await measure(page, `${BASE_URL}${route.path}`)
    console.log(`${route.name.padEnd(18)} ${JSON.stringify(metrics)}`)
    results.push({ route: route.name, path: route.path, ...metrics })
  }

  await browser.close()
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2))
  console.log(`\nWrote ${results.length} route metrics → ${OUT}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
