/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { SetupForm } from "@/components/auth/SetupForm"

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock("@/lib/actions/setup", () => ({ createFirstAdmin: jest.fn() }))

describe("SetupForm show-password toggle", () => {
  it("toggles the password field between hidden and visible", async () => {
    render(<SetupForm />)
    const field = screen.getByLabelText("Password")
    expect(field).toHaveAttribute("type", "password")
    const [toggle] = screen.getAllByRole("button", { name: "Show password" })
    await userEvent.click(toggle)
    expect(field).toHaveAttribute("type", "text")
    expect(toggle).toHaveAttribute("aria-pressed", "true")
    await userEvent.click(screen.getByRole("button", { name: "Hide password" }))
    expect(field).toHaveAttribute("type", "password")
  })

  it("toggles the confirm field independently", async () => {
    render(<SetupForm />)
    const confirm = screen.getByLabelText("Confirm password")
    const toggles = screen.getAllByRole("button", { name: "Show password" })
    expect(toggles).toHaveLength(2)
    await userEvent.click(toggles[1])
    expect(confirm).toHaveAttribute("type", "text")
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password")
  })
})
