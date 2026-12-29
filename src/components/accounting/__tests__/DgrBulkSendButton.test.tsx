import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import { DgrBulkSendButton } from "@/components/accounting/DgrBulkSendButton"
import { sendDgrReceiptsForYear } from "@/lib/actions/dgrReceipt"
import { DGR_BULK_SEND_CAP } from "@/lib/dgr"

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

test("after a failed send the result stays visible and the label shows the refreshed count", async () => {
  send.mockResolvedValue({ error: "Sent 0 of 1 receipts. May already have been delivered, check before resending: DGR-1." })
  const { rerender } = render(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={1} />)
  fireEvent.click(screen.getByRole("button", { name: "Send all unsent (1)" }))
  fireEvent.click(await screen.findByRole("button", { name: "Send all" }))
  expect(await screen.findByText(/check before resending/)).toBeInTheDocument()
  rerender(<DgrBulkSendButton fyEndYear={2025} fyText="FY2025" unsentCount={0} />)
  expect(screen.getByText(/check before resending/)).toBeInTheDocument()
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Email 0 unsent receipts")
})

it("tells the user drafts go first, then failed ones, and sends the year on confirm", async () => {
  ;(sendDgrReceiptsForYear as jest.Mock).mockResolvedValue({ success: "Sent 2 of 2 receipts." })
  render(<DgrBulkSendButton fyEndYear={2026} fyText="2025-26" unsentCount={2} />)
  fireEvent.click(screen.getByRole("button", { name: "Send all unsent (2)" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("drafts first, then failed ones")
  expect(sendDgrReceiptsForYear).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole("button", { name: "Send all" }))
  await waitFor(() => expect(sendDgrReceiptsForYear).toHaveBeenCalledWith(2026))
})

it("names the cap when more receipts are unsent than one run handles, and shows an error", async () => {
  ;(sendDgrReceiptsForYear as jest.Mock).mockResolvedValue({ error: "Not sent: DGR-1" })
  render(<DgrBulkSendButton fyEndYear={2026} fyText="2025-26" unsentCount={DGR_BULK_SEND_CAP + 5} />)
  fireEvent.click(screen.getByRole("button", { name: /Send all unsent/ }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent(`the first ${DGR_BULK_SEND_CAP} of ${DGR_BULK_SEND_CAP + 5}`)
  fireEvent.click(within(dialog).getByRole("button", { name: "Send all" }))
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not sent: DGR-1")
})
