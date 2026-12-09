import { test, expect } from "@playwright/test"
import { execFileSync } from "node:child_process"

// Mirrors MIN_FILL_MS in src/lib/formToken.ts.
const MIN_FILL_MS = 3_000
const slug = `e2e-smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

test.describe("public event registration", () => {
  test.beforeAll(() => {
    execFileSync("npx", ["tsx", "e2e/seedEvent.ts", slug], { stdio: "inherit" })
  })

  test("visitor registers for a free event", async ({ page }) => {
    await page.goto(`/e/${slug}`)
    const loadedAt = Date.now()
    await page.getByRole("button", { name: "Increase General quantity" }).click()
    await page.getByPlaceholder("General 1 — full name").fill("Smoke Tester")
    await page.getByLabel("First name").fill("Smoke")
    await page.getByLabel("Last name").fill("Tester")
    await page.getByLabel("Email").fill("smoke.tester@example.com")
    // The server rejects a form filled in under 3s (src/lib/formToken.ts).
    // Wait only the remaining delta, not a fixed sleep.
    const remaining = MIN_FILL_MS + 500 - (Date.now() - loadedAt)
    if (remaining > 0) await page.waitForTimeout(remaining)
    await page.getByRole("button", { name: "Reserve My Tickets" }).click()
    // First submit compiles the register route and success page under `next dev`.
    await expect(page).toHaveURL(new RegExp(`/e/${slug}/success`), { timeout: 45_000 })
  })
})
