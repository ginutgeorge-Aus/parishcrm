import { expect, type Page } from "@playwright/test"

// Demo admin from prisma/seed.ts (needs ALLOW_DEMO_SEED=true on a throwaway DB).
export async function loginAsAdmin(page: Page) {
  await page.goto("/login")
  await page.getByLabel("Email").fill("admin@example.com")
  await page.getByLabel("Password", { exact: true }).fill("admin123")
  await page.locator("form button[type=submit]").click()
  // First sign-in compiles the dashboard under `next dev`; allow for it.
  await expect(page).not.toHaveURL(/\/login/, { timeout: 45_000 })
}
