import { test, expect } from "@playwright/test"
import { execFileSync } from "node:child_process"

const slug = `e2e-smoke-${Date.now()}`

test.describe("public event registration", () => {
  test.beforeAll(() => {
    execFileSync("npx", ["tsx", "e2e/seedEvent.ts", slug], { stdio: "inherit" })
  })

  test("visitor registers for a free event", async ({ page }) => {
    await page.goto(`/e/${slug}`)
    await page.getByRole("button", { name: "Increase General quantity" }).click()
    await page.getByPlaceholder("General 1 — full name").fill("Smoke Tester")
    await page.getByLabel("First name").fill("Smoke")
    await page.getByLabel("Last name").fill("Tester")
    await page.getByLabel("Email").fill("smoke.tester@example.com")
    // The server rejects a form filled in under 3s (src/lib/formToken.ts).
    await page.waitForTimeout(3_500)
    await page.getByRole("button", { name: "Reserve My Tickets" }).click()
    await expect(page).toHaveURL(new RegExp(`/e/${slug}/success`))
  })
})
