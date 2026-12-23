/** @jest-environment jsdom */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { LetterSettingsForm } from "@/components/settings/LetterSettingsForm"
import { updateLetterSettings } from "@/lib/actions/settings"
import type { BankAccount, LetterSettings } from "@/lib/letterSettings"

jest.mock("@/lib/actions/settings", () => ({ updateLetterSettings: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
// letterSettings.ts pulls in the prisma adapter chain, which jsdom can't load
jest.mock("@/lib/prisma", () => ({ prisma: {} }))

const account = (fundLabel: string, taxDeductible: boolean): BankAccount => ({
  fundLabel, bank: "", bsb: "", account: "", accountName: "", taxDeductible,
})

const settings: LetterSettings = {
  general: account("Parish Offertory", false),
  building: account("Church Extension Fund", true),
  signerName: "", signerTitle: "",
  introTemplate: "", contributionsTemplate: "", closingTemplate: "",
}

describe("LetterSettingsForm", () => {
  beforeEach(() => jest.clearAllMocks())

  it("heads each bank subgroup with the church's configured fund label", () => {
    render(<LetterSettingsForm settings={settings} />)
    expect(screen.getByText("Parish Offertory")).toBeInTheDocument()
    expect(screen.getByText("Church Extension Fund")).toBeInTheDocument()
    expect(screen.getAllByLabelText("Fund label")).toHaveLength(2)
  })

  it("confirms a successful save with a toast", async () => {
    ;(updateLetterSettings as jest.Mock).mockResolvedValueOnce({ success: "Letter settings saved" })
    render(<LetterSettingsForm settings={settings} />)
    fireEvent.submit(screen.getAllByLabelText("Fund label")[0].closest("form")!)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Letter settings saved"))
  })

  it("keeps a warning visible inline instead of toasting", async () => {
    ;(updateLetterSettings as jest.Mock).mockResolvedValueOnce({ success: "Saved", warning: "Check the BSB" })
    render(<LetterSettingsForm settings={settings} />)
    fireEvent.submit(screen.getAllByLabelText("Fund label")[0].closest("form")!)
    expect(await screen.findByText("Check the BSB")).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
