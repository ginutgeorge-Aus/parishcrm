import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { ReverseTransactionButton, reenterHref } from "@/components/accounting/ReverseTransactionButton"
import { reverseTransaction } from "@/lib/actions/transaction"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }), unstable_rethrow: jest.fn() }))
jest.mock("@/lib/actions/transaction", () => ({ reverseTransaction: jest.fn() }))

const reverse = reverseTransaction as jest.Mock

beforeEach(() => jest.clearAllMocks())

test("reenterHref seeds the new-transaction form from the reversed row", () => {
  expect(reenterHref(12)).toBe("/accounting/transactions/new?from=12")
})

test("Reverse and re-enter reverses, then opens the pre-filled form", async () => {
  reverse.mockResolvedValue(undefined)
  render(<ReverseTransactionButton id={12} />)
  fireEvent.click(screen.getByRole("button", { name: "Reverse" }))
  fireEvent.click(await screen.findByRole("button", { name: "Reverse and re-enter" }))
  await waitFor(() => expect(push).toHaveBeenCalledWith("/accounting/transactions/new?from=12"))
  expect(reverse).toHaveBeenCalledWith(12)
})

test("plain Reverse does not navigate", async () => {
  reverse.mockResolvedValue(undefined)
  render(<ReverseTransactionButton id={12} />)
  fireEvent.click(screen.getByRole("button", { name: "Reverse" }))
  const dialog = await screen.findByRole("alertdialog")
  fireEvent.click(Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Reverse")!)
  await waitFor(() => expect(reverse).toHaveBeenCalledWith(12))
  expect(push).not.toHaveBeenCalled()
})

test("a failed reverse stays on the dialog and does not navigate", async () => {
  reverse.mockResolvedValue({ error: "Period locked" })
  render(<ReverseTransactionButton id={12} />)
  fireEvent.click(screen.getByRole("button", { name: "Reverse" }))
  fireEvent.click(await screen.findByRole("button", { name: "Reverse and re-enter" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Period locked")
  expect(push).not.toHaveBeenCalled()
})
