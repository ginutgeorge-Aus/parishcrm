import { test, expect } from "@playwright/test"
import { loginAsAdmin } from "./helpers"

test("admin can sign in and reach the dashboard", async ({ page }) => {
  await loginAsAdmin(page)
  await page.goto("/")
  await expect(page).not.toHaveURL(/\/login/)
  await expect(page.getByRole("heading", { name: /welcome back/i })).toBeVisible()
})

test("wrong password stays on the login page", async ({ page }) => {
  await page.goto("/login")
  await page.getByLabel("Email").fill("admin@example.com")
  await page.getByLabel("Password", { exact: true }).fill("not-the-password")
  await page.locator("form button[type=submit]").click()
  // Wait for the rejection itself so a wrongly successful login cannot slip past.
  await expect(page.getByText("Invalid email or password")).toBeVisible()
  await expect(page).toHaveURL(/\/login/)
})
