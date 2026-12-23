import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const push = jest.fn()
const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ submitSundaySchoolRegistration: jest.fn() }))
jest.mock("@/lib/appConfig", () => ({ TURNSTILE_SITE_KEY: "", APP_LOCALE: "en-AU", APP_CURRENCY: "AUD" }))
jest.mock("@/components/public/TurnstileWidget", () => ({ TurnstileWidget: () => null }))

import { submitSundaySchoolRegistration } from "@/lib/actions/sundaySchoolRegistration"
import { SundaySchoolRegistrationForm } from "../SundaySchoolRegistrationForm"

const submit = submitSundaySchoolRegistration as jest.Mock

function fillRequired() {
  const set = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } })
  set("f-first", "Pat")
  set("f-last", "Example")
  set("f-email", "pat@example.com")
  set("f-mobile", "0400000000")
  set("m-first", "Maya")
  set("m-last", "Example")
  set("m-email", "maya@example.com")
  set("m-mobile", "0400000009")
  set("a-street", "1 Example St")
  set("a-suburb", "Sampletown")
  set("a-state", "NSW")
  set("a-postcode", "2000")
  fireEvent.change(document.getElementById("c0-first")!, { target: { value: "Sam" } })
  fireEvent.change(document.getElementById("c0-last")!, { target: { value: "Example" } })
  fireEvent.change(document.getElementById("c0-dob")!, { target: { value: "2018-03-04" } })
  fireEvent.change(document.getElementById("c0-gender")!, { target: { value: "MALE" } })
  fireEvent.change(document.getElementById("c0-grade")!, { target: { value: "Year 2" } })
  fireEvent.change(document.getElementById("e-name")!, { target: { value: "Alex Example" } })
  fireEvent.change(document.getElementById("e-phone")!, { target: { value: "0400000001" } })
  fireEvent.click(screen.getByLabelText(/I have read the/))
}

beforeEach(() => jest.clearAllMocks())

it("submits the typed details and goes to the thank-you page", async () => {
  submit.mockResolvedValue({ success: "ok" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(push).toHaveBeenCalledWith("/sundayschoolform/success"))
  const arg = submit.mock.calls[0][0]
  expect(arg.website).toBe("")
  expect(arg.payload).toMatchObject({
    father: { firstName: "Pat", lastName: "Example", email: "pat@example.com", mobile: "0400000000" },
    mother: { firstName: "Maya", lastName: "Example", email: "maya@example.com", mobile: "0400000009" },
    children: [{ firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", gender: "MALE", grade: "Year 2", medicalNotes: null }],
    address: { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" },
    emergencyContact: { name: "Alex Example", phone: "0400000001" },
    photoConsent: false,
    privacyConsent: true,
    notes: null,
  })
})

it("resends the same idempotency key after a failed submit so a retry is not a second request", async () => {
  submit.mockResolvedValueOnce({ error: "Something went wrong" }).mockResolvedValueOnce({ success: "ok" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  await screen.findByRole("alert")
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  const [first, second] = submit.mock.calls.map((c) => c[0].idempotencyKey)
  expect(first).toMatch(/^[A-Za-z0-9-]{16,64}$/)
  expect(second).toBe(first)
})

it("uses a fresh idempotency key when the payload was edited after a failed submit", async () => {
  submit.mockResolvedValueOnce({ error: "Something went wrong" }).mockResolvedValueOnce({ success: "ok" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  await screen.findByRole("alert")
  fireEvent.change(document.getElementById("e-phone")!, { target: { value: "0400000002" } })
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  const [first, second] = submit.mock.calls.map((c) => c[0].idempotencyKey)
  expect(second).not.toBe(first)
})

it("renders and submits when crypto.randomUUID is unavailable (plain-http install)", async () => {
  submit.mockResolvedValue({ success: "ok" })
  const original = globalThis.crypto.randomUUID
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
  try {
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
    fillRequired()
    fireEvent.submit(container.querySelector("form")!)
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0][0].idempotencyKey).toMatch(/^[A-Za-z0-9-]{16,64}$/)
  } finally {
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: original, configurable: true })
  }
})

it("shows the server error and stays on the form", async () => {
  submit.mockResolvedValue({ error: "Too many submissions. Please try again later." })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  expect(await screen.findByRole("alert")).toHaveTextContent("Too many submissions")
  expect(push).not.toHaveBeenCalled()
})

it("adds and removes child rows, capped at the maximum", () => {
  render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  expect(screen.queryByRole("button", { name: /Remove child/ })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Add another child" }))
  expect(screen.getByText("Child 2")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Remove child 2" }))
  expect(screen.queryByText("Child 2")).toBeNull()
  for (let i = 0; i < 10; i++) {
    const add = screen.queryByRole("button", { name: "Add another child" })
    if (add) fireEvent.click(add)
  }
  expect(screen.getAllByText(/^Child \d$/)).toHaveLength(6)
})

it("carries the honeypot value so the server can reject a bot", async () => {
  submit.mockResolvedValue({ error: "Submission failed" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  fillRequired()
  fireEvent.change(container.querySelector('input[name="website"]')!, { target: { value: "http://spam" } })
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(submit).toHaveBeenCalled())
  expect(submit.mock.calls[0][0].website).toBe("http://spam")
})

it("shows the registration year at the top and asks for father and mother, not a guardian", () => {
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sunday School registration 2027")
  expect(screen.getByText("Registering for the 2027 Sunday School year")).toBeInTheDocument()
  expect(screen.getByText("Father")).toBeInTheDocument()
  expect(screen.getByText("Mother")).toBeInTheDocument()
  expect(container.textContent).not.toMatch(/guardian/i)
  // Every parent field is required.
  for (const id of ["f-first", "f-last", "f-email", "f-mobile", "m-first", "m-last", "m-email", "m-mobile"]) expect(document.getElementById(id)).toBeRequired()
  expect(screen.getByLabelText("School grade this year")).toBeInTheDocument()
})

describe("registration fee", () => {
  const fee = { paymentRequired: true, feePerChildCents: 2500, cardAvailable: true, bankAvailable: true }

  it("shows no payment step when no fee applies", () => {
    render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
    expect(screen.queryByText("Registration fee")).not.toBeInTheDocument()
  })

  it("shows the per-child fee and a total that follows the number of children", () => {
    render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} payment={fee} />)
    expect(screen.getByTestId("fee-total")).toHaveTextContent(/\$25\.00 per child.*Total \$25\.00/)
    fireEvent.click(screen.getByRole("button", { name: "Add another child" }))
    expect(screen.getByTestId("fee-total")).toHaveTextContent("Total $50.00")
  })

  it("offers only the methods that are available", () => {
    render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} payment={{ ...fee, cardAvailable: false }} />)
    expect(screen.queryByLabelText(/Pay online by card/)).not.toBeInTheDocument()
    expect(screen.getByLabelText(/Pay by bank transfer/)).toBeInTheDocument()
  })

  it("blocks submit until a method is chosen", async () => {
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} payment={fee} />)
    fillRequired()
    fireEvent.submit(container.querySelector("form")!)
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose how you will pay")
    expect(submit).not.toHaveBeenCalled()
  })

  it("sends the chosen method and follows the same-site path the server returns", async () => {
    submit.mockResolvedValue({ success: "ok", next: "/sundayschoolform/success?method=bank&ref=SS-1&amt=2500" })
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} payment={fee} />)
    fillRequired()
    fireEvent.click(screen.getByLabelText(/Pay by bank transfer/))
    fireEvent.submit(container.querySelector("form")!)
    await waitFor(() => expect(push).toHaveBeenCalledWith("/sundayschoolform/success?method=bank&ref=SS-1&amt=2500"))
    expect(submit.mock.calls[0][0].paymentMethod).toBe("BANK_TRANSFER")
  })

  it("ignores a next URL that is neither a same-site path nor Stripe checkout", async () => {
    submit.mockResolvedValue({ success: "ok", next: "https://evil.example/pay" })
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} payment={fee} />)
    fillRequired()
    fireEvent.click(screen.getByLabelText(/Pay online by card/))
    fireEvent.submit(container.querySelector("form")!)
    await waitFor(() => expect(push).toHaveBeenCalledWith("/sundayschoolform/success"))
  })

  it("refreshes the page's payment options, keeping typed details, when a fee was switched on after load", async () => {
    submit.mockResolvedValue({ error: "Choose how you will pay the registration fee.", field: "paymentMethod" })
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" year={2027} />)
    fillRequired()
    fireEvent.submit(container.querySelector("form")!)
    expect(await screen.findByRole("alert")).toHaveTextContent("registration fee now applies")
    expect(refresh).toHaveBeenCalled()
    expect((document.getElementById("f-first") as HTMLInputElement).value).toBe("Pat")
  })
})
