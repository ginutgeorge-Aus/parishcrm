import { test, expect, type Page } from "@playwright/test"
import { loginAsAdmin } from "./helpers"

// Register #3320 idea 125: the smallest supported phone width must not scroll sideways.
test.use({ viewport: { width: 375, height: 812 } })

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test("login page fits 375px", async ({ page }) => {
  await page.goto("/login")
  await expect(page.locator("form button[type=submit]")).toBeVisible()
  await expectNoHorizontalScroll(page)
})

test("dashboard fits 375px after sign-in", async ({ page }) => {
  await loginAsAdmin(page)
  await page.goto("/")
  await expect(page.getByRole("heading", { name: /welcome back/i })).toBeVisible()
  await expectNoHorizontalScroll(page)
})
