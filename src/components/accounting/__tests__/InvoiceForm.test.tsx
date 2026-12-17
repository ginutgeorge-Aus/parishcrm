import { render, screen, fireEvent } from "@testing-library/react"
import InvoiceForm from "@/components/accounting/InvoiceForm"

jest.mock("@/lib/actions/invoice", () => ({ createInvoice: jest.fn(), updateInvoice: jest.fn(), getRecipientContact: jest.fn() }))
jest.mock("@/lib/actions/customer", () => ({ createCustomerInline: jest.fn() }))
jest.mock("@/components/accounting/RecipientPicker", () => ({
  RecipientPicker: ({ onPick }: { onPick: (o: null) => void }) => <button type="button" onClick={() => onPick(null)}>Clear recipient</button>,
}))
const customerEdit = {
  id: 1, customerId: 3, personId: null, recipientName: "Example Scouts", recipientEmail: "", recipientAddress: "", recipientAbn: "51824753556",
  issueDate: "2026-10-01", dueDate: "2026-10-15", accountId: 4, fundId: null, notes: "", lines: [],
  updatedAt: new Date("2026-10-01T02:03:04.005Z"),
} as unknown as React.ComponentProps<typeof InvoiceForm>["edit"]

const props = {
  recipients: [{ kind: "customer" as const, id: 3, name: "Example Scouts" }],
  accounts: [{ id: 4, name: "Hall hire" }], funds: [], gstEnabled: true,
}

describe("InvoiceForm", () => {
  it("shows live totals with GST", () => {
    render(<InvoiceForm {...props} />)
    fireEvent.change(screen.getByLabelText("Line 1 description"), { target: { value: "Hall hire" } })
    fireEvent.change(screen.getByLabelText("Line 1 quantity"), { target: { value: "2" } })
    fireEvent.change(screen.getByLabelText("Line 1 unit price"), { target: { value: "150" } })
    expect(screen.getByTestId("invoice-subtotal")).toHaveTextContent("$300.00")
    expect(screen.getByTestId("invoice-gst")).toHaveTextContent("$30.00")
    expect(screen.getByTestId("invoice-total")).toHaveTextContent("$330.00")
  })
  it("accepts a comma-typed unit price", () => {
    render(<InvoiceForm {...props} />)
    fireEvent.change(screen.getByLabelText("Line 1 unit price"), { target: { value: "1,000.00" } })
    expect(screen.getByTestId("invoice-subtotal")).toHaveTextContent("$1,000.00")
  })
  it("hides GST controls when not registered", () => {
    render(<InvoiceForm {...props} gstEnabled={false} />)
    expect(screen.queryByLabelText("Line 1 GST")).not.toBeInTheDocument()
    expect(screen.queryByTestId("invoice-gst")).not.toBeInTheDocument()
  })
  it("labels each line field and only restores the 12-column row from sm:", () => {
    render(<InvoiceForm {...props} />)
    for (const f of ["description", "qty", "unitPrice"]) {
      expect(document.querySelector(`label[for="line-0-${f}"]`)).not.toBeNull()
    }
    expect(document.getElementById("line-0-description")!.closest("div.grid")).toHaveClass("grid-cols-2", "sm:grid-cols-12")
  })
  it("adds and removes lines", () => {
    render(<InvoiceForm {...props} />)
    fireEvent.click(screen.getByRole("button", { name: "Add line" }))
    expect(screen.getByLabelText("Line 2 description")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Remove line 2" }))
    expect(screen.queryByLabelText("Line 2 description")).not.toBeInTheDocument()
  })
  it("clears the previous recipient's contact when switching to a manual recipient", () => {
    const edit = {
      id: 1, customerId: 3, personId: null, recipientName: "Example Scouts",
      recipientEmail: "scouts@example.com", recipientAddress: "1 Example St",
      issueDate: "2026-10-01", dueDate: "2026-10-15", accountId: 4, fundId: null, notes: "", lines: [],
      updatedAt: new Date("2026-10-01T02:03:04.005Z"),
    } as unknown as React.ComponentProps<typeof InvoiceForm>["edit"]
    render(<InvoiceForm {...props} edit={edit} />)
    expect(screen.getByLabelText("Email")).toHaveValue("scouts@example.com")
    fireEvent.click(screen.getByRole("button", { name: "Clear recipient" }))
    expect(screen.getByLabelText("Email")).toHaveValue("")
    expect(screen.getByLabelText("Address")).toHaveValue("")
  })
  it("round-trips the loaded updatedAt as a hidden token when editing, and omits it on create", () => {
    const edit = {
      id: 1, customerId: 3, personId: null, recipientName: "Example Scouts", recipientEmail: "", recipientAddress: "",
      issueDate: "2026-10-01", dueDate: "2026-10-15", accountId: 4, fundId: null, notes: "", lines: [],
      updatedAt: new Date("2026-10-01T02:03:04.005Z"),
    } as unknown as React.ComponentProps<typeof InvoiceForm>["edit"]
    const { container, unmount } = render(<InvoiceForm {...props} edit={edit} />)
    expect(container.querySelector<HTMLInputElement>('input[name="updatedAt"]')?.value).toBe("2026-10-01T02:03:04.005Z")
    unmount()
    const created = render(<InvoiceForm {...props} />)
    expect(created.container.querySelector('input[name="updatedAt"]')).toBeNull()
  })
  it("shows the saved ABN as an editable field", () => {
    render(<InvoiceForm {...props} edit={customerEdit} />)
    const abn = screen.getByLabelText("ABN")
    expect(abn).toHaveValue("51824753556")
    fireEvent.change(abn, { target: { value: "12345678901" } })
    expect(abn).toHaveValue("12345678901")
  })
  it("asks for confirmation before saving when the name no longer matches the linked customer", () => {
    render(<InvoiceForm {...props} edit={customerEdit} />)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Other Group" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/ABN .* Example Scouts/)
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Keep this ABN" }))
    expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled()
    expect(screen.getByLabelText("ABN")).toHaveValue("51824753556")
  })
  it("clears the ABN when the user resets it after a name mismatch", () => {
    render(<InvoiceForm {...props} edit={customerEdit} />)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Other Group" } })
    fireEvent.click(screen.getByRole("button", { name: "Clear ABN" }))
    expect(screen.getByLabelText("ABN")).toHaveValue("")
    expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled()
  })
  it("does not treat editing the ABN as confirmation", () => {
    render(<InvoiceForm {...props} edit={customerEdit} />)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Other Group" } })
    fireEvent.change(screen.getByLabelText("ABN"), { target: { value: "51824753556 " } })
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled()
  })
  it("asks to confirm a saved draft whose name differs from its linked customer, comparing to the customer's name", () => {
    const edit = { ...customerEdit, recipientName: "Other Group" } as unknown as React.ComponentProps<typeof InvoiceForm>["edit"]
    render(<InvoiceForm {...props} edit={edit} />)
    expect(screen.getByRole("alert")).toHaveTextContent(/ABN .* Example Scouts/)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Example Scouts" } })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
  it("does not ask again when the name is restored", () => {
    render(<InvoiceForm {...props} edit={customerEdit} />)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Other Group" } })
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "example scouts" } })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled()
  })
})
