import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { RegistrationsTable } from "@/components/events/RegistrationsTable"
import { cancelRegistration, reactivateRegistration } from "@/lib/actions/registration"

jest.mock("@/lib/actions/registration", () => ({
  markPaid: jest.fn().mockResolvedValue({}),
  cancelRegistration: jest.fn().mockResolvedValue({}),
  reactivateRegistration: jest.fn().mockResolvedValue(undefined),
}))

const reg = (id: number, status: string, paymentRef: string | null = null) => ({
  id,
  firstName: `First${id}`,
  lastName: `Last${id}`,
  email: `e${id}@x.com`,
  phone: null,
  totalAmount: 10,
  paymentStatus: status,
  paymentRef,
  createdAt: new Date("2026-01-01"),
  items: [{ quantity: 1, ticketType: { name: "Adult" }, attendees: [{ name: `First${id} Last${id}` }] }],
})

describe("RegistrationsTable Cancel confirmation", () => {
  beforeEach(() => jest.clearAllMocks())

  it("does not fire cancelRegistration until the confirm dialog is accepted", async () => {
    render(<RegistrationsTable registrations={[reg(1, "PENDING")] as never} eventId={9} canEdit />)
    const table = screen.getByRole("table")
    await userEvent.click(within(table).getByRole("button", { name: "Cancel" }))
    // Dialog open, action not yet fired
    expect(cancelRegistration).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Cancel registration" }))
    expect(cancelRegistration).toHaveBeenCalledWith(1, 9)
  })
})

describe("RegistrationsTable cancel warning and reactivate (AUD-4-12)", () => {
  beforeEach(() => jest.clearAllMocks())

  it("warns that a card payment reference exists when cancelling a registration with paymentRef", async () => {
    render(<RegistrationsTable registrations={[reg(1, "PAID", "pi_abc")] as never} eventId={9} canEdit />)
    await userEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "Cancel" }))
    expect(screen.getByText(/card payment reference exists/i)).toBeInTheDocument()
    expect(screen.getByText(/check the payment in Stripe/i)).toBeInTheDocument()
  })

  it("shows no card warning when there is no paymentRef", async () => {
    render(<RegistrationsTable registrations={[reg(1, "PENDING")] as never} eventId={9} canEdit />)
    await userEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "Cancel" }))
    expect(screen.queryByText(/card payment reference exists/i)).not.toBeInTheDocument()
  })

  it("offers Reactivate only on cancelled rows and fires only after confirm", async () => {
    render(<RegistrationsTable registrations={[reg(2, "CANCELLED")] as never} eventId={9} canEdit />)
    await userEvent.click(screen.getByRole("button", { name: "Cancelled" }))
    const table = screen.getByRole("table")
    expect(within(table).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument()
    await userEvent.click(within(table).getByRole("button", { name: "Reactivate" }))
    expect(reactivateRegistration).not.toHaveBeenCalled()
    const buttons = screen.getAllByRole("button", { name: "Reactivate" })
    await userEvent.click(buttons[buttons.length - 1])
    expect(reactivateRegistration).toHaveBeenCalledWith(2, 9)
  })

  it("does not render Reactivate when canEdit is false", async () => {
    render(<RegistrationsTable registrations={[reg(2, "CANCELLED")] as never} eventId={9} canEdit={false} />)
    await userEvent.click(screen.getByRole("button", { name: "Cancelled" }))
    expect(screen.queryByRole("button", { name: "Reactivate" })).not.toBeInTheDocument()
  })
})

describe("RegistrationsTable All tab hides cancelled", () => {
  it("hides CANCELLED rows under All, shows them under Cancelled", async () => {
    render(
      <RegistrationsTable
        registrations={[reg(1, "PAID"), reg(2, "CANCELLED")] as never}
        eventId={9}
        canEdit
      />,
    )
    const table = screen.getByRole("table")
    // Default All tab: cancelled hidden
    expect(within(table).getByText("First1 Last1")).toBeInTheDocument()
    expect(within(table).queryByText("First2 Last2")).not.toBeInTheDocument()

    // Cancelled tab: only cancelled shown
    await userEvent.click(screen.getByRole("button", { name: "Cancelled" }))
    expect(within(table).queryByText("First1 Last1")).not.toBeInTheDocument()
    expect(within(table).getByText("First2 Last2")).toBeInTheDocument()
  })
})

describe("RegistrationsTable payment method column", () => {
  it("shows Card when paymentRef is set, Bank transfer when null", () => {
    render(
      <RegistrationsTable
        registrations={[reg(1, "PAID", "pi_abc"), reg(2, "PAID", null)] as never}
        eventId={9}
        canEdit
      />,
    )
    expect(screen.getByText("Card")).toBeInTheDocument()
    expect(screen.getByText("Bank transfer")).toBeInTheDocument()
  })
})

describe("RegistrationsTable free registrations", () => {
  it("AUD-4-02: hides Mark Paid for a free PENDING row and labels it No payment needed", () => {
    render(<RegistrationsTable registrations={[{ ...reg(1, "PENDING"), totalAmount: 0 }] as never} eventId={9} canEdit />)
    const table = screen.getByRole("table")
    expect(within(table).queryByRole("button", { name: "Mark Paid" })).not.toBeInTheDocument()
    expect(within(table).getByText("No payment needed")).toBeInTheDocument()
  })
})
