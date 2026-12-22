/** @jest-environment jsdom */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { ChurchInfoForm } from "@/components/settings/ChurchInfoForm"
import { updateChurchInfo } from "@/lib/actions/settings"

jest.mock("@/lib/actions/settings", () => ({ updateChurchInfo: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const props = { churchName: "Example Church", churchAddress: "", churchABN: "", churchEmail: "", churchWebsite: "" }

describe("ChurchInfoForm", () => {
  beforeEach(() => jest.clearAllMocks())

  it("confirms a successful save with a toast", async () => {
    ;(updateChurchInfo as jest.Mock).mockResolvedValueOnce({ success: "Church info saved" })
    render(<ChurchInfoForm {...props} />)
    fireEvent.submit(screen.getByLabelText("Church name").closest("form")!)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Church info saved"))
  })

  it("keeps a warning visible inline instead of toasting", async () => {
    ;(updateChurchInfo as jest.Mock).mockResolvedValueOnce({ success: "Saved", warning: "Check the ABN" })
    render(<ChurchInfoForm {...props} />)
    fireEvent.submit(screen.getByLabelText("Church name").closest("form")!)
    expect(await screen.findByText("Check the ABN")).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
