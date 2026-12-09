import { defineConfig, devices } from "@playwright/test"
import { assertSafeDatabaseUrl, loadE2eEnv } from "./e2e/env"

// Smoke suite (AUD-7-07 item e): login, create a transaction, one public
// registration. Run against `next dev` because DISABLE_OTP, the test-only second-factor
// bypass, is refused under NODE_ENV=production (src/auth.ts, src/lib/envCheck.ts).
// Needs a migrated + seeded Postgres (DATABASE_URL, ALLOW_DEMO_SEED=true).
// The suite signs in with the published demo password and DISABLE_OTP, and creates
// rows. Refuse anything but a local or CI-service database. Checked here (config
// load) so it fires before the dev server starts.
// Env files are loaded first so a DATABASE_URL held only in .env/.env.local is checked too.
// Unset is allowed here (tools such as knip load this file without a DB); the seed and cleanup
// scripts, the only writers, refuse an unset or non-local URL themselves.
loadE2eEnv()
assertSafeDatabaseUrl(false)

const PORT = 3100
const BASE_URL = `http://localhost:${PORT}`

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/globalSetup.ts",
  globalTeardown: "./e2e/globalTeardown.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  // Stay below the 20-minute job timeout in e2e.yml so the report still uploads.
  globalTimeout: process.env.CI ? 15 * 60_000 : undefined,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx next dev -p ${PORT}`,
    url: `${BASE_URL}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      DISABLE_OTP: "true",
      E2E_MOCK_EMAIL: "true",
      AUTH_URL: BASE_URL,
      AUTH_TRUST_HOST: "true",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
})
