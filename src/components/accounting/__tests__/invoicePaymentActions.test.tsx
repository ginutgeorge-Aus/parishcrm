import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { InvoicePaymentActions } from "@/components/accounting/InvoicePaymentActions"
import { VoidInvoiceDialog } from "@/components/accounting/VoidInvoiceDialog"
import { markInvoicePaid, unmarkInvoicePaid, listPaymentCandidates } from "@/lib/actions/invoicePayment"
import { voidInvoice } from "@/lib/actions/invoiceVoid"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }))
jest.mock("@/lib/actions/invoicePayment", () => ({ markInvoicePaid: jest.fn(), unmarkInvoicePaid: jest.fn(), listPaymentCandidates: jest.fn() }))
jest.mock("@/lib/actions/invoiceVoid", () => ({ voidInvoice: jest.fn() }))
jest.mock("@/lib/dates", () => ({ sydneyTodayYMD: () => "2026-10-20" }))

const banks = [{ id: 2, name: "Main" }, { id: 3, name: "Savings" }]
const candidate = { id: 50, date: "2026-10-18", amount: "330.00", reference: "INV-0007", paymentAccountName: "Main", accountName: "Donations" }

beforeEach(() => {
  jest.clearAllMocks()
  ;(markInvoicePaid as jest.Mock).mockResolvedValue({ success: "INV-0007 marked paid" })
})

const openDialog = () => fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))

describe("MarkPaidDialog", () => {
  it("links a suggested transaction", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([candidate])
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail={false} />)
    openDialog()
    fireEvent.click(await screen.findByLabelText(/2026-10-18/))
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    await waitFor(() => expect(markInvoicePaid).toHaveBeenCalledWith(11, { mode: "link", transactionId: 50, sendReceipt: false }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(await screen.findByText("INV-0007 marked paid")).toBeTruthy()
  })

  it("asks for a transaction before submitting in link mode", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([candidate])
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail />)
    openDialog()
    await screen.findByLabelText(/2026-10-18/)
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(await screen.findByText("Choose a transaction")).toBeTruthy()
    expect(markInvoicePaid).not.toHaveBeenCalled()
  })

  it("falls back to recording a new payment when nothing matches, with a receipt", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([])
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail />)
    openDialog()
    const account = await screen.findByLabelText("Bank account")
    fireEvent.change(account, { target: { value: "3" } })
    fireEvent.change(screen.getByLabelText("Payment date"), { target: { value: "2026-10-19" } })
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    await waitFor(() => expect(markInvoicePaid).toHaveBeenCalledWith(11, { mode: "create", date: "2026-10-19", paymentAccountId: 3, sendReceipt: true }))
  })

  it("says when candidates fail to load and falls back to recording", async () => {
    ;(listPaymentCandidates as jest.Mock).mockRejectedValue(new Error("network"))
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail={false} />)
    openDialog()
    expect(await screen.findByLabelText("Bank account")).toBeTruthy()
    expect(screen.getByText(/Couldn.t load matching transactions/)).toBeTruthy()
  })

  it("keeps the mode the user picked while candidates were loading", async () => {
    let resolve!: (v: unknown) => void
    ;(listPaymentCandidates as jest.Mock).mockReturnValue(new Promise((r) => { resolve = r }))
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail={false} />)
    openDialog()
    fireEvent.click(screen.getByLabelText("Record new payment"))
    resolve([candidate])
    await waitFor(() => expect(screen.getByLabelText("Bank account")).toBeTruthy())
    expect((screen.getByLabelText("Record new payment") as HTMLInputElement).checked).toBe(true)
  })

  it("keeps the result message after the invoice flips to PAID", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([])
    ;(markInvoicePaid as jest.Mock).mockResolvedValue({ success: "INV-0007 marked paid", warning: "Receipt not sent: no recipient email" })
    const { rerender } = render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail={false} />)
    openDialog()
    await screen.findByLabelText("Bank account")
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    await screen.findByText(/Receipt not sent/)
    rerender(<InvoicePaymentActions id={11} name="invoice INV-1" status="PAID" bankAccounts={[]} hasEmail={false} />)
    expect(screen.getByRole("button", { name: "Unmark paid" })).toBeTruthy()
    expect(screen.getByText("INV-0007 marked paid. Receipt not sent: no recipient email")).toBeTruthy()
  })

  it("shows the server error and stays open", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue({ error: "Unauthorized" })
    ;(markInvoicePaid as jest.Mock).mockResolvedValue({ error: "Period locked" })
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail={false} />)
    openDialog()
    await screen.findByLabelText("Bank account")
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(await screen.findByText("Period locked")).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("surfaces a receipt warning after marking paid", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([])
    ;(markInvoicePaid as jest.Mock).mockResolvedValue({ success: "INV-0007 marked paid", warning: "Receipt not sent: no consent" })
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={banks} hasEmail />)
    openDialog()
    await screen.findByLabelText("Bank account")
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(await screen.findByText("INV-0007 marked paid. Receipt not sent: no consent")).toBeTruthy()
  })

  it("explains when there is no bank account to record against", async () => {
    ;(listPaymentCandidates as jest.Mock).mockResolvedValue([])
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="SENT" bankAccounts={[]} hasEmail={false} />)
    openDialog()
    expect(await screen.findByText(/No active bank account/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(await screen.findByText("Choose a bank account")).toBeTruthy()
  })
})

describe("InvoicePaymentActions — unmark", () => {
  it("unmarks after confirming", async () => {
    ;(unmarkInvoicePaid as jest.Mock).mockResolvedValue({ success: "Payment unlinked — INV-0007 is unpaid again" })
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="PAID" bankAccounts={banks} hasEmail />)
    fireEvent.click(screen.getByRole("button", { name: "Unmark paid" }))
    fireEvent.click(await screen.findByRole("button", { name: "Unmark paid" }))
    expect(await screen.findByText("Payment unlinked — INV-0007 is unpaid again")).toBeTruthy()
    expect(unmarkInvoicePaid).toHaveBeenCalledWith(11)
  })
  it("shows an error", async () => {
    ;(unmarkInvoicePaid as jest.Mock).mockResolvedValue({ error: "Period locked" })
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="PAID" bankAccounts={banks} hasEmail />)
    fireEvent.click(screen.getByRole("button", { name: "Unmark paid" }))
    fireEvent.click(await screen.findByRole("button", { name: "Unmark paid" }))
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Period locked")
  })
  it("does nothing when not confirmed", async () => {
    render(<InvoicePaymentActions id={11} name="invoice INV-1" status="PAID" bankAccounts={banks} hasEmail />)
    fireEvent.click(screen.getByRole("button", { name: "Unmark paid" }))
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(unmarkInvoicePaid).not.toHaveBeenCalled()
  })
})

describe("VoidInvoiceDialog", () => {
  const openVoid = () => fireEvent.click(screen.getByRole("button", { name: "Void" }))
  it("needs a reason, then voids and refreshes", async () => {
    ;(voidInvoice as jest.Mock).mockResolvedValue({ success: "INV-0007 voided" })
    render(<VoidInvoiceDialog id={11} />)
    openVoid()
    const submit = screen.getByRole("button", { name: "Void invoice" }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Duplicate" } })
    fireEvent.click(submit)
    await waitFor(() => expect(voidInvoice).toHaveBeenCalledWith(11, "Duplicate"))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })
  it("shows the server error", async () => {
    ;(voidInvoice as jest.Mock).mockResolvedValue({ error: "Unmark the payment before voiding" })
    render(<VoidInvoiceDialog id={11} />)
    openVoid()
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "x" } })
    fireEvent.click(screen.getByRole("button", { name: "Void invoice" }))
    expect(await screen.findByText("Unmark the payment before voiding")).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })
})
