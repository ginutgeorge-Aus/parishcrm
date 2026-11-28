import { render } from "@testing-library/react"
import NotFound from "@/app/not-found"

test("custom 404 renders no <style> element (CSP style-src is nonce-only, #1027)", () => {
  const { container } = render(<NotFound />)
  expect(container.querySelector("style")).toBeNull()
  expect(container.querySelector("[style]")).toBeNull()
  expect(container.textContent).toContain("Page not found")
})
