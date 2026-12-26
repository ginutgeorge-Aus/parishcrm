import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DeceasedButton } from "../DeceasedButton"
import { setPersonDeceased } from "@/lib/actions/person"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }))
jest.mock("@/lib/actions/person", () => ({ setPersonDeceased: jest.fn() }))
const mockSet = setPersonDeceased as jest.Mock

beforeEach(() => { jest.clearAllMocks() })

describe("DeceasedButton", () => {
  it("marks deceased and refreshes", async () => {
    mockSet.mockResolvedValue({ success: true })
    render(<DeceasedButton personId={1} familyId={2} deceased={false} />)
    await userEvent.click(screen.getByRole("button", { name: "Mark deceased" }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(mockSet).toHaveBeenCalledWith(1, 2, true)
  })
  it("clears the flag when already deceased", async () => {
    mockSet.mockResolvedValue({ success: true })
    render(<DeceasedButton personId={1} familyId={2} deceased />)
    await userEvent.click(screen.getByRole("button", { name: "Clear deceased" }))
    await waitFor(() => expect(mockSet).toHaveBeenCalledWith(1, 2, false))
  })
  it("shows a returned error inline and does not refresh", async () => {
    mockSet.mockResolvedValue({ error: "Not allowed" })
    render(<DeceasedButton personId={1} familyId={2} deceased={false} />)
    await userEvent.click(screen.getByRole("button", { name: "Mark deceased" }))
    expect(await screen.findByText("Not allowed")).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
  it("shows a generic retry message when the call rejects", async () => {
    mockSet.mockRejectedValue(new Error("network"))
    render(<DeceasedButton personId={1} familyId={2} deceased={false} />)
    await userEvent.click(screen.getByRole("button", { name: "Mark deceased" }))
    expect(await screen.findByText(/try again/i)).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
})
