import { render, screen } from "@testing-library/react"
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
})
