import { chromium, type FullConfig } from "@playwright/test"

// `next dev` compiles routes on first hit and the very first credential sign-in
// has been seen to fail while the auth route compiles. Warm the sign-in path
// once so the specs themselves run against compiled routes. Result is ignored.
export default async function globalSetup(config: FullConfig) {
  // The suite signs in with the published demo password and DISABLE_OTP. Refuse
  // to run against anything but a local or CI-service database.
  const host = new URL(process.env.DATABASE_URL ?? "postgresql://missing@invalid/db").hostname
  if (!["localhost", "127.0.0.1", "::1", "[::1]", "postgres"].includes(host)) {
    throw new Error(
      `Refusing to run e2e: DATABASE_URL host "${host}" is not localhost, 127.0.0.1 or the "postgres" CI service. ` +
        "The suite creates rows and signs in with demo credentials; use a throwaway database.",
    )
  }
  const baseURL = config.projects[0].use.baseURL
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ baseURL })
    for (let i = 0; i < 2; i++) {
      await page.goto("/login", { timeout: 120_000 })
      await page.getByLabel("Email").fill("admin@example.com")
      await page.getByLabel("Password", { exact: true }).fill("admin123")
      await page.locator("form button[type=submit]").click()
      const ok = await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 90_000 }).then(() => true, () => false)
      if (ok) break
    }
    await page.goto("/accounting/transactions/new", { timeout: 120_000 }).catch(() => {})
  } finally {
    await browser.close()
  }
}
