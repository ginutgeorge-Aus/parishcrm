import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { FamilyForm } from "../FamilyForm"

describe("FamilyForm no-greetings switch", () => {
  it("is unticked by default", () => {
    render(<FamilyForm action={jest.fn()} />)
    expect(screen.getByLabelText(/No greetings/)).not.toBeChecked()
  })
  it("is ticked when the family has it set, and posts as noGreetings", () => {
    render(<FamilyForm action={jest.fn()} family={{ name: "Fam", noGreetings: true }} />)
    const box = screen.getByLabelText(/No greetings/)
    expect(box).toBeChecked()
    expect(box).toHaveAttribute("name", "noGreetings")
  })
  it("submits noGreetings=on when ticked and omits it when not", async () => {
    const action = jest.fn(async () => ({ error: "stay on form" }))
    render(<FamilyForm action={action} family={{ name: "Fam" }} />)
    fireEvent.click(screen.getByRole("button", { name: /save/i }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect((action.mock.calls[0] as unknown as [unknown, FormData])[1].get("noGreetings")).toBeNull()

    fireEvent.click(screen.getByLabelText(/No greetings/))
    fireEvent.click(await screen.findByRole("button", { name: /^save$/i }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    expect((action.mock.calls[1] as unknown as [unknown, FormData])[1].get("noGreetings")).toBe("on")
  })
})
