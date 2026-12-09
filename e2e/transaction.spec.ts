import { test, expect } from "@playwright/test"
import { loginAsAdmin } from "./helpers"

test("admin creates a transaction", async ({ page }) => {
  const description = `E2E smoke ${Date.now()}`
  await loginAsAdmin(page)
  await page.goto("/accounting/transactions/new")

  await page.getByLabel("Amount", { exact: false }).fill("12.34")
  await page.getByLabel("Description").fill(description)
  await page.locator("#account").click()
  await page.getByRole("option").first().click()
  await page.locator("#paymentAccount").click()
  await page.getByRole("option").first().click()
  await page.locator("form button[type=submit]").last().click()

  await expect(page).toHaveURL(/\/accounting\/transactions(?!\/new)/)
  await page.goto("/accounting/transactions")
  await expect(page.getByText(description).locator("visible=true").first()).toBeVisible()
})
