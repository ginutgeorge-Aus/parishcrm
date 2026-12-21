import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import { RegistrationsTable } from "@/components/events/RegistrationsTable"

jest.mock("@/lib/actions/registration", () => ({
  getRegistrationDetail: jest.fn().mockResolvedValue({
    data: {
      id: 7, firstName: "Jane", lastName: "Doe", email: "jane@x.com", phone: null,
      totalAmount: 20, paymentStatus: "PAID", paymentMethod: "Card",
      orderAnswers: [], attendees: [],
    },
  }),
  markPaid: jest.fn(),
  cancelRegistration: jest.fn(),
}))
import { getRegistrationDetail } from "@/lib/actions/registration"

const regs = [{
  id: 7, firstName: "Jane", lastName: "Doe", email: "jane@x.com", phone: null,
  totalAmount: 20, paymentStatus: "PAID", paymentRef: "pi_1", publicToken: "REG-AAAA1111BBBB2222CCCC3333DDDD4444", createdAt: new Date("2026-01-01"),
  items: [{ quantity: 1, ticketType: { name: "Adult" }, attendees: [{ name: "Jane Doe" }] }],
}]

it("opens the detail dialog when the booker name is clicked", async () => {
  render(<RegistrationsTable registrations={regs} eventId={3} canEdit />)
  const table = screen.getByRole("table")
  fireEvent.click(within(table).getByRole("button", { name: /Jane Doe/i }))
  await waitFor(() => expect(getRegistrationDetail).toHaveBeenCalledWith(7))
})

describe("Mark Paid confirm", () => {
  const pending = [{ ...regs[0], paymentStatus: "PENDING", paymentRef: null }]

  it("does not call markPaid on the first click, only after confirming", async () => {
    const { markPaid } = jest.requireMock("@/lib/actions/registration")
    markPaid.mockResolvedValue({ success: true })
    render(<RegistrationsTable registrations={pending} eventId={3} canEdit />)
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "Mark Paid" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("Jane Doe")
    expect(markPaid).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark paid" }))
    await waitFor(() => expect(markPaid).toHaveBeenCalledWith(7, 3))
  })
})

describe("reference column and search", () => {
  const other = {
    ...regs[0], id: 8, firstName: "John", lastName: "Smith", publicToken: "REG-9999EEEE8888FFFF7777000011112222",
    items: [{ quantity: 1, ticketType: { name: "Adult" }, attendees: [{ name: "John Smith" }] }],
  }

  it("shows the REG- reference in its own column", () => {
    render(<RegistrationsTable registrations={[regs[0]]} eventId={3} canEdit />)
    const table = screen.getByRole("table")
    expect(within(table).getByRole("columnheader", { name: "Reference" })).toBeInTheDocument()
    expect(within(table).getByText("REG-AAAA1111BBBB2222CCCC3333DDDD4444")).toBeInTheDocument()
  })

  it("filters rows by a pasted reference, case-insensitively and ignoring surrounding spaces", () => {
    render(<RegistrationsTable registrations={[regs[0], other]} eventId={3} canEdit />)
    fireEvent.change(screen.getByRole("searchbox", { name: /reference or name/i }), { target: { value: "  reg-9999eeee  " } })
    const table = screen.getByRole("table")
    expect(within(table).getByText("John Smith")).toBeInTheDocument()
    expect(within(table).queryByText("Jane Doe")).not.toBeInTheDocument()
  })

  it("also matches the booker name and shows the empty state when nothing matches", () => {
    render(<RegistrationsTable registrations={[regs[0], other]} eventId={3} canEdit />)
    const box = screen.getByRole("searchbox", { name: /reference or name/i })
    fireEvent.change(box, { target: { value: "jane" } })
    expect(within(screen.getByRole("table")).getByText("Jane Doe")).toBeInTheDocument()
    expect(within(screen.getByRole("table")).queryByText("John Smith")).not.toBeInTheDocument()
    fireEvent.change(box, { target: { value: "zzz" } })
    expect(within(screen.getByRole("table")).getByText("No registrations.")).toBeInTheDocument()
  })
})
