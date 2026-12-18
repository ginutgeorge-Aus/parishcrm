// The Turnstile site key is read once at module scope (in useRegistrationForm),
// so this scenario lives in its own file with the env set BEFORE the component
// loads — same pattern as TurnstileWidget.configured.test.tsx.
process.env.TURNSTILE_SITE_KEY = "test-site-key"

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock("@/lib/actions/eventCheckout", () => ({ startEventCheckout: jest.fn() }))

const { render, screen, act, fireEvent, waitFor } = require("@testing-library/react")
const { RegistrationForm } = require("@/components/public-event/RegistrationForm")
const { TURNSTILE_LOAD_TIMEOUT_MS, TURNSTILE_LOAD_FAILED_MESSAGE } = require("@/components/public/TurnstileWidget")

const baseProps = {
  slug: "test-event",
  ticketTypes: [{ id: 1, name: "General", price: 0, capacity: null }],
  soldCounts: {},
  customQuestions: [],
  allSoldOut: false,
  formToken: "tok",
}

afterEach(() => {
  delete (globalThis as unknown as { turnstile?: unknown }).turnstile
})

describe("RegistrationForm Turnstile load-failure fallback", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("shows the fallback message once the load timeout elapses with no widget mounted", () => {
    render(<RegistrationForm {...baseProps} />)
    expect(screen.queryByText(TURNSTILE_LOAD_FAILED_MESSAGE)).toBeNull()

    act(() => { jest.advanceTimersByTime(TURNSTILE_LOAD_TIMEOUT_MS) })

    expect(screen.getByRole("alert")).toHaveTextContent(TURNSTILE_LOAD_FAILED_MESSAGE)
  })

  it("names the configured church email in the fallback message", () => {
    render(<RegistrationForm {...baseProps} churchEmail="office@demo.example.com" />)

    act(() => { jest.advanceTimersByTime(TURNSTILE_LOAD_TIMEOUT_MS) })

    expect(screen.getByRole("alert")).toHaveTextContent("contact your church administrator at office@demo.example.com.")
  })

  it("does not show the fallback once the widget mounts before the timeout", () => {
    (globalThis as unknown as { turnstile?: unknown }).turnstile = {
      render: () => "widget-1",
      remove: jest.fn(),
    }
    render(<RegistrationForm {...baseProps} />)

    act(() => { jest.advanceTimersByTime(TURNSTILE_LOAD_TIMEOUT_MS) })

    expect(screen.queryByText(TURNSTILE_LOAD_FAILED_MESSAGE)).toBeNull()
  })
})

describe("RegistrationForm Turnstile reset after a submit", () => {
  it("re-arms the widget and re-blocks submit after the server rejects, since the token was spent", async () => {
    const reset = jest.fn()
    ;(globalThis as unknown as { turnstile?: unknown }).turnstile = {
      render: (_el: unknown, opts: { callback: (t: string) => void }) => { opts.callback("tok-1"); return "widget-1" },
      reset,
    }
    ;(globalThis as unknown as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ error: "Registration failed" }) })
    const { container } = render(<RegistrationForm {...baseProps} />)
    fireEvent.click(screen.getByLabelText(/Increase General quantity/i))
    fireEvent.change(screen.getByLabelText(/General 1/i), { target: { value: "Jane Doe" } })
    fireEvent.change(container.querySelector("#reg-firstName"), { target: { value: "Jane" } })
    fireEvent.change(container.querySelector("#reg-lastName"), { target: { value: "Doe" } })
    fireEvent.change(container.querySelector("#reg-email"), { target: { value: "a@b.co" } })
    fireEvent.submit(container.querySelector("form"))
    await waitFor(() => expect(reset).toHaveBeenCalledWith("widget-1"))
    expect(screen.getByText(/Complete the verification/i)).toBeInTheDocument()
  })
})
