import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ retrySundaySchoolCardPayment: jest.fn() }))

import { retrySundaySchoolCardPayment } from "@/lib/actions/sundaySchoolRegistration"
import { RetryCardPayment } from "../RetryCardPayment"

const retry = retrySundaySchoolCardPayment as jest.Mock
beforeEach(() => jest.clearAllMocks())

it("sends the parent to the paid confirmation, not an error, when the fee turns out to be already paid", async () => {
  retry.mockResolvedValue({ success: "This registration fee is already paid. Thank you." })
  render(<RetryCardPayment token="tok" />)
  await userEvent.click(screen.getByRole("button", { name: "Try card payment again" }))
  await waitFor(() => expect(push).toHaveBeenCalledWith("/sundayschoolform/success?paid=1"))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("shows the server's error message", async () => {
  retry.mockResolvedValue({ error: "nope" })
  render(<RetryCardPayment token="tok" />)
  await userEvent.click(screen.getByRole("button", { name: "Try card payment again" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("nope")
  expect(push).not.toHaveBeenCalled()
})
