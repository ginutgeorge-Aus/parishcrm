import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ markSundaySchoolRegistrationPaid: jest.fn() }))
jest.mock("@/lib/appConfig", () => ({ APP_LOCALE: "en-AU", APP_CURRENCY: "AUD" }))
jest.mock("sonner", () => ({ toast: { success: jest.fn() } }))

import { markSundaySchoolRegistrationPaid } from "@/lib/actions/sundaySchoolRegistration"
import { AwaitingBankTransfer } from "../AwaitingBankTransfer"

const markPaid = markSundaySchoolRegistrationPaid as jest.Mock
const rows = [{ id: 8, parentName: "Pat Example", feeCents: 5000, submitted: "2026-12-12" }]

beforeEach(() => jest.clearAllMocks())

it("renders nothing when no approved request owes a transfer", () => {
  const { container } = render(<AwaitingBankTransfer rows={[]} />)
  expect(container).toBeEmptyDOMElement()
})

it("shows the reference and fee and marks a request paid", async () => {
  markPaid.mockResolvedValue({ success: "Marked as paid" })
  render(<AwaitingBankTransfer rows={rows} />)
  expect(screen.getByText(/SS-8/)).toHaveTextContent("$50.00")
  fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
  // Nothing is written until the reviewer confirms the dialog.
  expect(markPaid).not.toHaveBeenCalled()
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("SS-8")
  fireEvent.click(within(dialog).getByRole("button", { name: "Mark paid" }))
  await waitFor(() => expect(markPaid).toHaveBeenCalledWith(8))
  await waitFor(() => expect(refresh).toHaveBeenCalled())
})

it("does not mark paid when the confirm dialog is cancelled", async () => {
  render(<AwaitingBankTransfer rows={rows} />)
  fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }))
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  expect(markPaid).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByRole("button", { name: "Mark paid" })).toHaveFocus())
})

it("shows the server error and does not refresh when marking fails", async () => {
  markPaid.mockResolvedValue({ error: "This registration is not an unpaid bank transfer." })
  render(<AwaitingBankTransfer rows={rows} />)
  fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Mark paid" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("not an unpaid bank transfer")
  expect(refresh).not.toHaveBeenCalled()
  // Focus returns to the row button once the dialog closes, so the failure is not announced from <body>.
  await waitFor(() => expect(screen.getByRole("button", { name: "Mark paid" })).toHaveFocus())
})
