import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { DgrBulkSendButton } from "@/components/accounting/DgrBulkSendButton"
import { sendDgrReceiptsForYear } from "@/lib/actions/dgrReceipt"

jest.mock("@/lib/actions/dgrReceipt", () => ({ sendDgrReceiptsForYear: jest.fn() }))
jest.mock("next/navigation", () => ({ unstable_rethrow: jest.fn() }))

const send = sendDgrReceiptsForYear as jest.Mock

beforeEach(() => send.mockReset())

test("renders nothing when no receipts are unsent and no run is retained", () => {
  const { container } = render(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={0} />)
  expect(container).toBeEmptyDOMElement()
})

test("after a successful send the retained count is cleared", async () => {
  send.mockResolvedValue({ success: "Sent 1 of 1 receipts." })
  const { rerender, container } = render(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={1} />)
  fireEvent.click(screen.getByRole("button", { name: "Send all unsent (1)" }))
  fireEvent.click(await screen.findByRole("button", { name: "Send all" }))
  await waitFor(() => expect(send).toHaveBeenCalledWith(2025))
  // Server revalidation now reports zero unsent receipts.
  rerender(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={0} />)
  await waitFor(() => expect(container).toBeEmptyDOMElement())
})

test("after a failed send the retained count keeps the dialog result visible", async () => {
  send.mockResolvedValue({ error: "Sent 0 of 1 receipts. May already have been delivered, check before resending: DGR-1." })
  const { rerender } = render(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={1} />)
  fireEvent.click(screen.getByRole("button", { name: "Send all unsent (1)" }))
  fireEvent.click(await screen.findByRole("button", { name: "Send all" }))
  expect(await screen.findByText(/check before resending/)).toBeInTheDocument()
  rerender(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={0} />)
  expect(screen.getByText(/check before resending/)).toBeInTheDocument()
})
