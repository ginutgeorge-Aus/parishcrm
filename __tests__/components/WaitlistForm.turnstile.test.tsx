// The Turnstile site key is read once at module scope, so env is set before the
// component loads (same pattern as TurnstileWidget.configured.test.tsx).
process.env.TURNSTILE_SITE_KEY = "test-site-key"

jest.mock("@/components/NonceProvider", () => ({ useNonce: () => undefined }))

const { render, screen, fireEvent, waitFor, act } = require("@testing-library/react")
const { WaitlistForm } = require("@/components/public-event/WaitlistForm")

afterEach(() => {
  delete (globalThis as unknown as { turnstile?: unknown }).turnstile
})

it("clears the consumed Turnstile token and remounts the widget after a failed join", async () => {
  const renders: Array<(t: string) => void> = []
  ;(globalThis as unknown as { turnstile?: unknown }).turnstile = {
    render: (_el: HTMLElement, opts: { callback: (t: string) => void }) => {
      renders.push(opts.callback)
      return `w${renders.length}`
    },
    remove: jest.fn(),
  }
  global.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ error: "Waitlist failed" }) })

  render(<WaitlistForm slug="camp" soldOutTypes={[{ id: 7, name: "Adult" }]} allSoldOut formToken="t" />)
  fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Ann" } })
  fireEvent.change(screen.getByLabelText(/email/i), { target: { value: "a@b.com" } })
  await act(async () => renders[0]("used-token"))
  const btn = screen.getByRole("button", { name: /join waitlist/i })
  expect(btn).toBeEnabled()
  fireEvent.click(btn)

  await waitFor(() => expect(renders).toHaveLength(2)) // widget remounted for a fresh challenge
  await waitFor(() => expect(screen.getByRole("button", { name: /join waitlist/i })).toBeDisabled()) // stale token dropped
  expect(screen.getByRole("alert")).toHaveTextContent("Waitlist failed. Complete the verification again, then retry.")

  await act(async () => renders[1]("fresh-token"))
  expect(screen.getByRole("button", { name: /join waitlist/i })).toBeEnabled()
})
