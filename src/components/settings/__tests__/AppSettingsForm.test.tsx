/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { AppSettingsForm } from "../AppSettingsForm"
import { upsertSetting } from "@/lib/actions/settings"

jest.mock("@/lib/actions/settings", () => ({ upsertSetting: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const props = {
  ownerNotificationEmail: "",
  membershipSecretaryEmail: "",
  idleTimeoutMinutes: 60,
  cardFeePercent: "1.7",
  cardFeeFixed: "0.30",
  showMembership: false,
  showCardFee: false,
}

describe("AppSettingsForm aria-describedby", () => {
  it("links the description automatically", () => {
    render(<AppSettingsForm {...props} />)
    expect(screen.getByLabelText("Notification email address")).toHaveAccessibleDescription(/Receives failed-login alerts/)
  })

  it("adds the save error to the description once it fails", async () => {
    ;(upsertSetting as jest.Mock).mockResolvedValueOnce({ error: "Enter a valid email" })
    render(<AppSettingsForm {...props} />)
    const input = screen.getByLabelText("Notification email address")
    expect(input.getAttribute("aria-describedby")).toBe("owner-email-desc")

    fireEvent.change(input, { target: { value: "bad" } })
    fireEvent.submit(input.closest("form")!)
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Enter a valid email")
    expect(alert.id).toBe("owner-email-error")
    expect(input.getAttribute("aria-describedby")).toBe("owner-email-desc owner-email-error")
    expect(input).toHaveAccessibleDescription(/Enter a valid email/)
  })
})

describe("AppSettingsForm card-fee confirm checkbox", () => {
  const feeProps = { ...props, showCardFee: true }
  const box = () => screen.getByLabelText("Allow above Stripe's cost (1.7%)") as HTMLInputElement

  it("labels the cost from CARD_FEE_COST", () => {
    render(<AppSettingsForm {...feeProps} />)
    expect(box()).toBeInTheDocument()
    expect(screen.getByLabelText("Allow above Stripe's cost ($0.30)")).toBeInTheDocument()
  })

  it("stays ticked after a rejected save and posts confirmAboveCost", async () => {
    ;(upsertSetting as jest.Mock).mockResolvedValueOnce({ error: "Max 10%" })
    render(<AppSettingsForm {...feeProps} />)
    fireEvent.click(box())
    fireEvent.submit(box().closest("form")!)
    await screen.findByText("Max 10%")
    const fd = (upsertSetting as jest.Mock).mock.calls.at(-1)[1] as FormData
    expect(fd.get("confirmAboveCost")).toBe("true")
    await waitFor(() => expect(box().checked).toBe(true))
  })

  it("is unticked again after a successful save", async () => {
    ;(upsertSetting as jest.Mock).mockResolvedValueOnce({ success: "Saved" })
    render(<AppSettingsForm {...feeProps} />)
    fireEvent.click(box())
    fireEvent.submit(box().closest("form")!)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved"))
    await waitFor(() => expect(box().checked).toBe(false))
  })
})
