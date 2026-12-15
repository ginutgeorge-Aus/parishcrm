import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ submitSundaySchoolRegistration: jest.fn() }))
jest.mock("@/lib/appConfig", () => ({ TURNSTILE_SITE_KEY: "" }))
jest.mock("@/components/public/TurnstileWidget", () => ({ TurnstileWidget: () => null }))

import { submitSundaySchoolRegistration } from "@/lib/actions/sundaySchoolRegistration"
import { SundaySchoolRegistrationForm } from "../SundaySchoolRegistrationForm"

const submit = submitSundaySchoolRegistration as jest.Mock

function fillRequired() {
  const set = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } })
  set("p-first", "Pat")
  set("p-last", "Example")
  set("p-email", "pat@example.com")
  set("p-mobile", "0400000000")
  fireEvent.change(document.getElementById("c0-first")!, { target: { value: "Sam" } })
  fireEvent.change(document.getElementById("c0-last")!, { target: { value: "Example" } })
  fireEvent.change(document.getElementById("c0-dob")!, { target: { value: "2018-03-04" } })
  fireEvent.change(document.getElementById("c0-grade")!, { target: { value: "Year 2" } })
  fireEvent.change(document.getElementById("e-name")!, { target: { value: "Alex Example" } })
  fireEvent.change(document.getElementById("e-phone")!, { target: { value: "0400000001" } })
  fireEvent.click(screen.getByLabelText(/I have read the/))
}

beforeEach(() => jest.clearAllMocks())

it("submits the typed details and goes to the thank-you page", async () => {
  submit.mockResolvedValue({ success: "ok" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(push).toHaveBeenCalledWith("/sundayschoolform/success"))
  const arg = submit.mock.calls[0][0]
  expect(arg.website).toBe("")
  expect(arg.payload).toMatchObject({
    parent: { firstName: "Pat", lastName: "Example", email: "pat@example.com", mobile: "0400000000" },
    children: [{ firstName: "Sam", lastName: "Example", dateOfBirth: "2018-03-04", gender: null, grade: "Year 2", medicalNotes: null }],
    emergencyContact: { name: "Alex Example", phone: "0400000001" },
    photoConsent: false,
    privacyConsent: true,
    notes: null,
  })
})

it("resends the same idempotency key after a failed submit so a retry is not a second request", async () => {
  submit.mockResolvedValueOnce({ error: "Something went wrong" }).mockResolvedValueOnce({ success: "ok" })
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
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
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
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
    const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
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
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
  fillRequired()
  fireEvent.submit(container.querySelector("form")!)
  expect(await screen.findByRole("alert")).toHaveTextContent("Too many submissions")
  expect(push).not.toHaveBeenCalled()
})

it("adds and removes child rows, capped at the maximum", () => {
  render(<SundaySchoolRegistrationForm churchName="Test Church" />)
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
  const { container } = render(<SundaySchoolRegistrationForm churchName="Test Church" />)
  fillRequired()
  fireEvent.change(container.querySelector('input[name="website"]')!, { target: { value: "http://spam" } })
  fireEvent.submit(container.querySelector("form")!)
  await waitFor(() => expect(submit).toHaveBeenCalled())
  expect(submit.mock.calls[0][0].website).toBe("http://spam")
})
