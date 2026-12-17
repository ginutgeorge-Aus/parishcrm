/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { PendingRequestsPanel } from "@/components/groups/PendingRequestsPanel"
import { approveGroupMemberRequest, rejectGroupMemberRequest } from "@/lib/actions/group"

jest.mock("@/lib/actions/group", () => ({ approveGroupMemberRequest: jest.fn(), rejectGroupMemberRequest: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() } }))

const rows = [{ id: 5, personName: "Sam Demo", familyName: "Demo", requestedBy: "Leader One" }]

beforeEach(() => jest.clearAllMocks())

describe("PendingRequestsPanel", () => {
  it("toasts on a successful approve", async () => {
    ;(approveGroupMemberRequest as jest.Mock).mockResolvedValue(undefined)
    render(<PendingRequestsPanel requests={rows} />)
    await userEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added Sam Demo."))
    expect(approveGroupMemberRequest).toHaveBeenCalledWith(5)
  })

  it("toasts on a successful reject", async () => {
    ;(rejectGroupMemberRequest as jest.Mock).mockResolvedValue(undefined)
    render(<PendingRequestsPanel requests={rows} />)
    await userEvent.click(screen.getByRole("button", { name: "Reject" }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Rejected Sam Demo."))
  })

  it("shows an error inline and no toast on failure", async () => {
    ;(approveGroupMemberRequest as jest.Mock).mockResolvedValue({ error: "Request not found or already decided" })
    render(<PendingRequestsPanel requests={rows} />)
    await userEvent.click(screen.getByRole("button", { name: "Approve" }))
    expect(await screen.findByText("Request not found or already decided")).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("disables Approve with the reason but keeps Reject enabled", async () => {
    ;(rejectGroupMemberRequest as jest.Mock).mockResolvedValue(undefined)
    render(<PendingRequestsPanel requests={rows} approveDisabledReason="Approving is unavailable right now." />)
    expect(screen.getByText("Approving is unavailable right now.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
    const reject = screen.getByRole("button", { name: "Reject" })
    expect(reject).toBeEnabled()
    await userEvent.click(reject)
    await waitFor(() => expect(rejectGroupMemberRequest).toHaveBeenCalledWith(5))
    expect(approveGroupMemberRequest).not.toHaveBeenCalled()
  })
})
