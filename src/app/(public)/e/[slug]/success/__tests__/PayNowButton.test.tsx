import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PayNowButton } from "../PayNowButton"
import { REGISTRATION_LINK_EXPIRED_MESSAGE } from "@/lib/registrationLink"

jest.mock("@/lib/actions/eventCheckout", () => ({ startExistingRegistrationCheckout: jest.fn() }))
import { startExistingRegistrationCheckout } from "@/lib/actions/eventCheckout"
const mStart = startExistingRegistrationCheckout as jest.Mock

// jsdom 26 (jest-environment-jsdom 30) made `window.location` non-configurable —
// Object.defineProperty/delete on it both throw, and a raw assignment silently
// no-ops (jsdom logs "Not implemented: navigation", never updating the value).
// So the redirect is asserted through the mockable `navigateTo` wrapper instead
// of `window.location.href` directly.
jest.mock("@/lib/navigate", () => ({ navigateTo: jest.fn() }))
import { navigateTo } from "@/lib/navigate"
const mNavigate = navigateTo as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
})

it("shows the card-fee note only when passCardFee is set", () => {
  const { rerender } = render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@example.com" />)
  expect(screen.queryByText(/card processing fee/i)).not.toBeInTheDocument()
  rerender(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={true} churchEmail="office@example.com" />)
  expect(screen.getByText(/card processing fee/i)).toBeInTheDocument()
})

it("shows the exact card fee when a fee label is supplied", () => {
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={true} feeLabel="$1.23" churchEmail="office@example.com" />)
  expect(screen.getByText(/card processing fee of \$1\.23/i)).toBeInTheDocument()
})

it("never shows a fee amount when passCardFee is off, even with a label", () => {
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} feeLabel="$1.23" churchEmail="office@example.com" />)
  expect(screen.queryByText(/\$1\.23/)).not.toBeInTheDocument()
})

it("redirects to the Stripe URL on success", async () => {
  mStart.mockResolvedValue({ ok: true, url: "https://stripe.test/pay" })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@example.com" />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  expect(mStart).toHaveBeenCalledWith("fete", "tok-42")
  expect(mNavigate).toHaveBeenCalledWith("https://stripe.test/pay")
})

it("shows the expiry message with a contact path for an invalid or expired link", async () => {
  mStart.mockResolvedValue({ ok: false, status: 404, error: REGISTRATION_LINK_EXPIRED_MESSAGE })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@church.test" />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent(/expired/i)
  expect(alert).toHaveTextContent(/contact the church office/i)
})

it("surfaces an error message when the action fails", async () => {
  mStart.mockResolvedValue({ ok: false, status: 400, error: "Online payment unavailable" })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@church.test" />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Online payment unavailable")
})

it("adds the church contact email to the error message", async () => {
  mStart.mockResolvedValue({ ok: false, status: 404, error: "Registration not found" })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@church.test" />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Registration not found Questions? Contact us at office@church.test")
  expect(screen.getByRole("link", { name: "office@church.test" })).toHaveAttribute("href", "mailto:office@church.test")
})

it("omits the contact line for a transient 429 rate-limit error", async () => {
  mStart.mockResolvedValue({ ok: false, status: 429, error: "Too many requests. Try again shortly." })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="office@church.test" />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent("Too many requests")
  expect(alert).not.toHaveTextContent("office@church.test")
})

it("renders no contact line or empty mailto link when the church email is blank (AUD-8-60)", async () => {
  mStart.mockResolvedValue({ ok: false, status: 404, error: "Registration not found" })
  render(<PayNowButton slug="fete" publicToken="tok-42" passCardFee={false} churchEmail="  " />)
  await userEvent.click(screen.getByRole("button", { name: /pay now by card/i }))
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent("Registration not found")
  expect(alert).not.toHaveTextContent("Contact us")
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})
