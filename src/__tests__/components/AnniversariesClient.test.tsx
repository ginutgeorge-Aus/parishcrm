import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { AnniversariesClient } from "@/components/people/AnniversariesClient"
import { sendAnniversaryEmailsBulk } from "@/lib/actions/anniversary"

jest.mock("@/lib/actions/anniversary", () => ({
  sendAnniversaryEmail: jest.fn(),
  sendAnniversaryEmailsBulk: jest.fn(),
}))

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}))

const mockSendAll = sendAnniversaryEmailsBulk as jest.Mock

const dueToday = {
  familyId: 1,
  names: "Alice & Bob",
  family: "Smith",
  date: "2026-06-15",
  years: 10,
  daysUntil: 0,
  hasEmail: true,
  emailConsent: true,
}

beforeEach(() => jest.clearAllMocks())

describe("AnniversariesClient bulk filter (due today only)", () => {
  it("is disabled when the only eligible row is not due today", () => {
    render(<AnniversariesClient rows={[{ ...dueToday, daysUntil: 3 }]} windowDays={7} canEdit={true} />)
    expect(screen.getByRole("button", { name: /send all due today \(0\)/i })).toBeDisabled()
  })

  it("is disabled when a due-today row has no consent", () => {
    render(<AnniversariesClient rows={[{ ...dueToday, emailConsent: false }]} windowDays={7} canEdit={true} />)
    expect(screen.getByRole("button", { name: /send all due today \(0\)/i })).toBeDisabled()
  })

  it("counts only due-today eligible rows and enables the button", () => {
    render(
      <AnniversariesClient
        rows={[dueToday, { ...dueToday, familyId: 2, daysUntil: 5 }]}
        windowDays={7}
        canEdit={true}
      />,
    )
    expect(screen.getByRole("button", { name: /send all due today \(1\)/i })).toBeEnabled()
  })

  it("is not rendered when canEdit is false", () => {
    render(<AnniversariesClient rows={[dueToday]} windowDays={7} canEdit={false} />)
    expect(screen.queryByRole("button", { name: /send all/i })).toBeNull()
  })

  it("calls the bulk action with no window argument and shows the summary", async () => {
    mockSendAll.mockResolvedValue({ sent: 1, skipped: 0, failed: 0, sentIds: [1] })
    render(<AnniversariesClient rows={[dueToday]} windowDays={14} canEdit={true} />)
    fireEvent.click(screen.getByRole("button", { name: /send all due today/i }))
    await waitFor(() => {
      expect(mockSendAll).toHaveBeenCalledWith()
      expect(screen.getByText(/Sent 1, skipped 0, failed 0/)).toBeInTheDocument()
    })
  })

  it("marks only the families the server confirms as sent", async () => {
    mockSendAll.mockResolvedValue({ sent: 1, skipped: 0, failed: 0, sentIds: [1] })
    render(<AnniversariesClient rows={[dueToday, { ...dueToday, familyId: 2, names: "Cy & Di" }]} windowDays={7} canEdit={true} />)
    fireEvent.click(screen.getByRole("button", { name: /send all due today \(2\)/i }))
    await waitFor(() => expect(screen.getByText(/Sent 1, skipped 0, failed 0/)).toBeInTheDocument())
    // One family confirmed (mobile card + desktop table); the other stays eligible.
    expect(screen.getAllByText("Sent")).toHaveLength(2)
    expect(screen.getByRole("button", { name: /send all due today \(1\)/i })).toBeInTheDocument()
  })

  it("does not mark a family sent when the server excluded it (flagged after page load)", async () => {
    mockSendAll.mockResolvedValue({ sent: 0, skipped: 0, failed: 0, sentIds: [] })
    render(<AnniversariesClient rows={[dueToday]} windowDays={7} canEdit={true} />)
    fireEvent.click(screen.getByRole("button", { name: /send all due today/i }))
    await waitFor(() => expect(screen.getByText(/Sent 0, skipped 0, failed 0/)).toBeInTheDocument())
    expect(screen.queryByText("Sent")).not.toBeInTheDocument()
  })

  it("never counts a no-greetings family in the due-today bulk filter", () => {
    render(<AnniversariesClient rows={[{ ...dueToday, noGreetings: true }]} windowDays={7} canEdit={true} />)
    expect(screen.getByRole("button", { name: /send all due today \(0\)/i })).toBeDisabled()
  })
})
