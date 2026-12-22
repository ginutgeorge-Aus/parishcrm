import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({
  approveSundaySchoolRegistration: jest.fn(),
  rejectSundaySchoolRegistration: jest.fn(),
  markSundaySchoolRegistrationPaid: jest.fn(),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn() } }))

import { approveSundaySchoolRegistration, markSundaySchoolRegistrationPaid, rejectSundaySchoolRegistration } from "@/lib/actions/sundaySchoolRegistration"
import { toast } from "sonner"
import { RegistrationReview } from "../RegistrationReview"

const approve = approveSundaySchoolRegistration as jest.Mock
const reject = rejectSundaySchoolRegistration as jest.Mock
const markPaid = markSundaySchoolRegistrationPaid as jest.Mock

const reg = {
  id: 9,
  submitted: "2026-12-12",
  payment: { method: null, status: "UNPAID" as const, feeCents: null },
  parents: [
    { name: "Pat Example", email: "pat@example.com", mobile: "0400000000" },
    { name: "Maya Example", email: "maya@example.com", mobile: "0400000009" },
  ],
  emergency: { name: "Alex Example", phone: "0400000001" },
  photoConsent: true,
  notes: null,
  children: [
    { name: "Sam Example", dateOfBirth: "2018-03-04", grade: "Year 2", medicalNotes: "Peanut allergy" },
    { name: "Kim Example", dateOfBirth: "2020-05-06", grade: "Prep", medicalNotes: null },
  ],
  matches: [{ familyId: 42, familyName: "Example", reason: "email" as const, memberCount: 3, address: null }],
}
const classes = [{ id: 3, name: "Year 2", location: "Hall" }]

beforeEach(() => jest.clearAllMocks())

it("shows the registration details including the medical note", () => {
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  expect(screen.getByText(/Father: Pat Example/)).toBeInTheDocument()
  expect(screen.getByText(/Mother: Maya Example/)).toBeInTheDocument()
  expect(screen.getByText(/maya@example.com/)).toBeInTheDocument()
  expect(screen.getByRole("heading", { name: "Sunday School 2027 registration" })).toBeInTheDocument()
  expect(screen.getByText(/Peanut allergy/)).toBeInTheDocument()
  expect(screen.getByText(/school grade Year 2/)).toBeInTheDocument()
})

it("shows a registration submitted before two parents were collected without a father/mother label", () => {
  const { container } = render(<RegistrationReview reg={{ ...reg, parents: [reg.parents[0]] }} classes={classes} year={2027} />)
  expect(screen.getByText("Pat Example")).toBeInTheDocument()
  expect(container.textContent).not.toMatch(/Father|Mother|guardian/)
})

it("approves into a new family by default, enrolling only the child given a class", async () => {
  approve.mockResolvedValue({ success: "Registration approved", familyId: 50 })
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.change(screen.getByLabelText("Class for Sam Example"), { target: { value: "3" } })
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(approve).toHaveBeenCalledWith(9, { mode: "create" }, [
    { childIndex: 0, classId: 3 }, { childIndex: 1, classId: null },
  ]))
  await waitFor(() => expect(refresh).toHaveBeenCalled())
})

it("merges into the chosen existing family", async () => {
  approve.mockResolvedValue({ success: "Registration approved", familyId: 42 })
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(approve).toHaveBeenCalledWith(9, { mode: "merge", familyId: 42 }, expect.any(Array)))
})

const regAddress = { street: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000" }
const oldAddress = { street: "9 Old Rd", suburb: "Oldtown", state: "VIC", postcode: "3000" }
const withAddresses = { ...reg, address: regAddress, matches: [{ ...reg.matches[0], address: oldAddress }] }

it("shows the registration's address in the details", () => {
  render(<RegistrationReview reg={withAddresses} classes={classes} year={2027} />)
  expect(screen.getByTestId("registration-address")).toHaveTextContent("1 Example St, Sampletown NSW 2000")
})

it("offers both addresses when the chosen family already has one, keeping the existing by default", async () => {
  approve.mockResolvedValue({ success: "Registration approved", familyId: 42 })
  render(<RegistrationReview reg={withAddresses} classes={classes} year={2027} />)
  expect(screen.queryByTestId("address-choice")).not.toBeInTheDocument() // new family selected: no choice
  fireEvent.click(screen.getByLabelText(/Add to/))
  const choice = screen.getByTestId("address-choice")
  expect(choice).toHaveTextContent("9 Old Rd, Oldtown VIC 3000")
  expect(choice).toHaveTextContent("1 Example St, Sampletown NSW 2000")
  expect(within(choice).getByLabelText(/Keep existing/)).toBeChecked()
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(approve).toHaveBeenCalledWith(9, { mode: "merge", familyId: 42 }, expect.any(Array)))
})

it("sends the registration's address when the reviewer picks it", async () => {
  approve.mockResolvedValue({ success: "Registration approved", familyId: 42 })
  render(<RegistrationReview reg={withAddresses} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  fireEvent.click(within(screen.getByTestId("address-choice")).getByLabelText(/Use registration/))
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(approve).toHaveBeenCalledWith(9, { mode: "merge", familyId: 42, address: "registration" }, expect.any(Array)))
})

it("does not send the choice after switching back to a new family", async () => {
  approve.mockResolvedValue({ success: "Registration approved", familyId: 42 })
  render(<RegistrationReview reg={withAddresses} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  fireEvent.click(within(screen.getByTestId("address-choice")).getByLabelText(/Use registration/))
  fireEvent.click(screen.getByLabelText("Create a new family"))
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(approve).toHaveBeenCalledWith(9, { mode: "create" }, expect.any(Array)))
})

it("says the address will be added when the chosen family has none, with no choice", () => {
  render(<RegistrationReview reg={{ ...withAddresses, matches: [{ ...reg.matches[0], address: null }] }} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  expect(screen.queryByTestId("address-choice")).not.toBeInTheDocument()
  expect(screen.getByText(/has no address yet/)).toBeInTheDocument()
})

it("shows no address choice for an older registration without an address", () => {
  render(<RegistrationReview reg={{ ...reg, matches: [{ ...reg.matches[0], address: oldAddress }] }} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  expect(screen.queryByTestId("address-choice")).not.toBeInTheDocument()
})

it("shows the approval result, naming any existing child that was updated", async () => {
  approve.mockResolvedValue({ success: "Registration approved. Existing child updated: Sam Example.", familyId: 42 })
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Registration approved. Existing child updated: Sam Example."))
  expect(refresh).toHaveBeenCalled()
})

it("shows an approval error and does not refresh", async () => {
  approve.mockResolvedValue({ error: "A chosen class is no longer available (archived or its year is locked). Pick another." })
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("no longer available")
  expect(refresh).not.toHaveBeenCalled()
})

it("rejects with a note", async () => {
  reject.mockResolvedValue({ success: "Registration rejected" })
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByRole("button", { name: "Reject" }))
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "duplicate" } })
  fireEvent.click(screen.getByRole("button", { name: "Confirm reject" }))
  await waitFor(() => expect(reject).toHaveBeenCalledWith(9, "duplicate"))
})

it("shows a retry message instead of an unhandled rejection when the action throws", async () => {
  approve.mockRejectedValue(new Error("network"))
  render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByRole("button", { name: "Approve" }))
  expect(await screen.findByText(/Something went wrong/)).toBeInTheDocument()
  expect(refresh).not.toHaveBeenCalled()
})

it("an unreadable registration offers reject only", async () => {
  reject.mockResolvedValue({ success: "Registration rejected" })
  render(<RegistrationReview reg={{ id: 9, submitted: "2026-12-12", unreadable: true }} classes={classes} year={2027} />)
  expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
  expect(screen.getByText(/Unreadable Sunday School 2027 registration/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Reject" }))
  await waitFor(() => expect(reject).toHaveBeenCalledWith(9, "Unreadable submission"))
  await waitFor(() => expect(refresh).toHaveBeenCalled())
})

it("when the family-match lookup failed, says so and blocks approval until a reload", () => {
  render(<RegistrationReview reg={{ ...reg, matches: null }} classes={classes} year={2027} />)
  expect(screen.getByRole("alert")).toHaveTextContent(/could not check for existing families/i)
  expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled()
})

it("when the year is locked by rollover, explains it and disables the class pickers", () => {
  render(<RegistrationReview reg={reg} classes={[]} yearLocked year={2027} />)
  expect(screen.getByRole("status")).toHaveTextContent(/locked by rollover/i)
  expect(screen.getByLabelText("Class for Sam Example")).toBeDisabled()
  expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
})

it("blocks approval when the picked family is no longer a match, until another choice is made", () => {
  const { rerender } = render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
  fireEvent.click(screen.getByLabelText(/Add to/))
  rerender(<RegistrationReview reg={{ ...reg, matches: [] }} classes={classes} year={2027} />)
  expect(screen.getByRole("alert")).toHaveTextContent(/no longer a match/i)
  expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
  fireEvent.click(screen.getByLabelText("Create a new family"))
  expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
})

describe("fee payment", () => {
  const bank = { ...reg, payment: { method: "BANK_TRANSFER" as const, status: "UNPAID" as const, feeCents: 5000 } }

  it("shows no fee line for a registration from before fees existed", () => {
    render(<RegistrationReview reg={reg} classes={classes} year={2027} />)
    expect(screen.queryByTestId("payment-line")).not.toBeInTheDocument()
  })

  it("shows the fee, method and status, with Mark paid for an unpaid bank transfer", async () => {
    markPaid.mockResolvedValue({ success: "Marked as paid" })
    render(<RegistrationReview reg={bank} classes={classes} year={2027} />)
    expect(screen.getByTestId("payment-line")).toHaveTextContent(/\$50\.00.*Bank transfer.*Not yet paid/)
    fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
    expect(markPaid).not.toHaveBeenCalled() // asks first
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("SS-9")
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark paid" }))
    await waitFor(() => expect(markPaid).toHaveBeenCalledWith(9))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it("does not mark paid when the confirm dialog is dismissed", async () => {
    render(<RegistrationReview reg={bank} classes={classes} year={2027} />)
    fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(markPaid).not.toHaveBeenCalled()
    // Focus returns to the button that opened the dialog, not to <body>.
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark paid" })).toHaveFocus())
  })

  it("returns focus to Mark paid when marking fails", async () => {
    markPaid.mockResolvedValue({ error: "This registration is not an unpaid bank transfer." })
    render(<RegistrationReview reg={bank} classes={classes} year={2027} />)
    fireEvent.click(screen.getByRole("button", { name: "Mark paid" }))
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Mark paid" }))
    expect(await screen.findByText(/not an unpaid bank transfer/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark paid" })).toHaveFocus())
  })

  it("offers no Mark paid for a card registration or a paid one", () => {
    const { rerender } = render(<RegistrationReview reg={{ ...bank, payment: { ...bank.payment, method: "CARD" as const } }} classes={classes} year={2027} />)
    expect(screen.queryByRole("button", { name: "Mark paid" })).not.toBeInTheDocument()
    rerender(<RegistrationReview reg={{ ...bank, payment: { ...bank.payment, status: "PAID" as const } }} classes={classes} year={2027} />)
    expect(screen.getByTestId("payment-line")).toHaveTextContent("Paid")
    expect(screen.queryByRole("button", { name: "Mark paid" })).not.toBeInTheDocument()
  })
})
