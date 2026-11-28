import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import { DgrReceiptRowActions } from "@/components/accounting/DgrReceiptRowActions"
import { sendDgrReceipt } from "@/lib/actions/dgrReceipt"

jest.mock("@/lib/actions/dgrReceipt", () => ({ sendDgrReceipt: jest.fn(), deleteDgrReceipt: jest.fn() }))

const props = { id: 5, receiptNo: "DGR-2026-001", donorName: "Jane Donor", donorEmail: "jane@example.com", canManage: true, canSend: true, sendVerb: "Send" as const }

beforeEach(() => jest.clearAllMocks())

it("does not send on the first click; confirm names receipt, donor, email and the freeze", async () => {
  ;(sendDgrReceipt as jest.Mock).mockResolvedValue({ success: "Sent" })
  render(<DgrReceiptRowActions {...props} status="DRAFT" />)
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("DGR-2026-001")
  expect(dialog).toHaveTextContent("Jane Donor")
  expect(dialog).toHaveTextContent("jane@example.com")
  expect(dialog).toHaveTextContent("can no longer be edited or deleted")
  expect(sendDgrReceipt).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole("button", { name: "Send" }))
  await waitFor(() => expect(sendDgrReceipt).toHaveBeenCalledWith(5, "jane@example.com"))
})

it("offers no send action for a SENT receipt", () => {
  render(<DgrReceiptRowActions {...props} status="SENT" canSend={false} />)
  expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Resend" })).not.toBeInTheDocument()
})

it("labels the action Resend for an UNKNOWN receipt and keeps the dialog open on error", async () => {
  ;(sendDgrReceipt as jest.Mock).mockResolvedValue({ error: "SMTP down" })
  render(<DgrReceiptRowActions {...props} status="UNKNOWN" sendVerb="Resend" />)
  fireEvent.click(screen.getByRole("button", { name: "Resend" }))
  const dialog = await screen.findByRole("alertdialog")
  fireEvent.click(within(dialog).getByRole("button", { name: "Resend" }))
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("SMTP down")
})
