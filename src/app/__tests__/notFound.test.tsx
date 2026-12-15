import { render } from "@testing-library/react"
import NotFound, { metadata } from "@/app/not-found"
import { getChurchSettings } from "@/lib/churchSettings"

jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn() }))
const settingsMock = getChurchSettings as jest.Mock

beforeEach(() => settingsMock.mockResolvedValue({ name: "Test Church" }))

async function renderNotFound() {
  return render(await NotFound())
}

test("custom 404 renders no <style> element (CSP style-src is nonce-only, #1027)", async () => {
  const { container } = await renderNotFound()
  expect(container.querySelector("style")).toBeNull()
  expect(container.querySelector("[style]")).toBeNull()
  expect(container.textContent).toContain("Page not found")
})

test("custom 404 is branded with the church name and crest", async () => {
  const { container } = await renderNotFound()
  expect(container.textContent).toContain("Test Church")
  expect(container.querySelector('img[src*="crest-header"]')).not.toBeNull()
  expect(container.querySelector("a[href='/']")).not.toBeNull()
})

test("custom 404 still renders when settings cannot be read", async () => {
  settingsMock.mockRejectedValue(new Error("db down"))
  const { container } = await renderNotFound()
  expect(container.textContent).toContain("Page not found")
})

test("custom 404 sets a page title", () => {
  expect(metadata.title).toBe("Page not found")
})
