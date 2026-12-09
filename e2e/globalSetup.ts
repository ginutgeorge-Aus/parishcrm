import { chromium, type FullConfig } from "@playwright/test"

// `next dev` compiles routes on first hit and the very first credential sign-in
// has been seen to fail while the auth route compiles. Warm the sign-in path
// once so the specs themselves run against compiled routes. Result is ignored.
export default async function globalSetup(config: FullConfig) {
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
