import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NewPersonFamilyForm } from "@/components/people/NewPersonFamilyForm"

const families = [
  { id: 1, name: "Alpha", memberNo: "M001" },
  { id: 2, name: "Beta", memberNo: null },
]

describe("NewPersonFamilyForm", () => {
  it("keeps Continue focusable and explained while no family is chosen, and blocks submit", async () => {
    const action = jest.fn()
    render(<NewPersonFamilyForm families={families} action={action} />)
    const btn = screen.getByRole("button", { name: "Continue" })
    expect(btn).not.toBeDisabled()
    expect(btn).toHaveAttribute("aria-disabled", "true")
    expect(btn).toHaveAttribute("aria-describedby", "family-continue-hint")
    expect(document.getElementById("family-continue-hint")).toHaveTextContent("Choose a family to continue.")
    btn.focus()
    expect(btn).toHaveFocus()
    await userEvent.click(btn)
    expect(action).not.toHaveBeenCalled()
  })

  it("enables Continue and drops the hint once a family is chosen", async () => {
    render(<NewPersonFamilyForm families={families} action={jest.fn()} />)
    await userEvent.click(screen.getByRole("combobox"))
    await userEvent.click(screen.getByRole("option", { name: /Beta/ }))
    const btn = screen.getByRole("button", { name: "Continue" })
    expect(btn).toHaveAttribute("aria-disabled", "false")
    expect(btn).not.toHaveAttribute("aria-describedby")
    expect(document.getElementById("family-continue-hint")).toBeNull()
  })
})
