/** @jest-environment jsdom */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { VenueUsageSettingsForm } from "@/components/settings/VenueUsageSettingsForm"
import { updateVenueUsageSettings } from "@/lib/actions/venueUsage"
import type { VenueUsageSettings } from "@/lib/venueUsageSettings"

jest.mock("@/lib/actions/venueUsage", () => ({ updateVenueUsageSettings: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const settings = {
  enabled: false, venueName: "", contactName: "", contactEmail: "", ccEmail: "", bookingCcEmails: "", replyToEmail: "",
} as unknown as VenueUsageSettings

describe("VenueUsageSettingsForm", () => {
  beforeEach(() => jest.clearAllMocks())

  it("confirms a successful save with a toast", async () => {
    ;(updateVenueUsageSettings as jest.Mock).mockResolvedValueOnce({ success: "Venue settings saved" })
    render(<VenueUsageSettingsForm settings={settings} />)
    fireEvent.submit(screen.getByLabelText("Venue name").closest("form")!)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Venue settings saved"))
  })

  it("keeps a warning visible inline instead of toasting", async () => {
    ;(updateVenueUsageSettings as jest.Mock).mockResolvedValueOnce({ success: "Saved", warning: "No contact email" })
    render(<VenueUsageSettingsForm settings={settings} />)
    fireEvent.submit(screen.getByLabelText("Venue name").closest("form")!)
    expect(await screen.findByText("No contact email")).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
