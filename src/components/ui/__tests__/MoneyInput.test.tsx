import { fireEvent, render, screen } from "@testing-library/react"
import { MoneyInput } from "@/components/ui/MoneyInput"

function hidden(container: HTMLElement) {
  return container.querySelector('input[type="hidden"][name="amount"]') as HTMLInputElement
}

describe("MoneyInput", () => {
  it("uses a text box with the decimal keypad", () => {
    render(<MoneyInput id="amount" name="amount" />)
    const box = screen.getByRole("textbox")
    expect(box).toHaveAttribute("inputmode", "decimal")
    expect(box).not.toHaveAttribute("name")
  })

  it("accepts commas and posts the plain value", () => {
    const { container } = render(<MoneyInput id="amount" name="amount" />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "$1,234.5" } })
    expect(hidden(container).value).toBe("1234.50")
    expect(screen.getByText(/= \$1,234\.50/)).toBeInTheDocument()
  })

  it("shows the starting value and reports changes", () => {
    const onValueChange = jest.fn()
    const { container } = render(<MoneyInput id="amount" name="amount" defaultValue="25.00" onValueChange={onValueChange} />)
    expect(hidden(container).value).toBe("25.00")
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "1,000" } })
    expect(onValueChange).toHaveBeenLastCalledWith("1000.00")
  })

  it("flags text that is not an amount and blocks submit", () => {
    render(<MoneyInput id="amount" name="amount" required />)
    const box = screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(box, { target: { value: "12x" } })
    expect(screen.getByText("Not a valid amount")).toBeInTheDocument()
    expect(box.validity.customError).toBe(true)
    fireEvent.change(box, { target: { value: "12" } })
    expect(box.validity.customError).toBe(false)
  })

  it("rejects zero when required but allows it when optional", () => {
    const { rerender } = render(<MoneyInput id="amount" name="amount" required />)
    const box = screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(box, { target: { value: "0.00" } })
    expect(screen.getByText("Amount must be greater than 0")).toBeInTheDocument()
    expect(box.validity.customError).toBe(true)
    rerender(<MoneyInput id="amount" name="amount" />)
    expect((screen.getByRole("textbox") as HTMLInputElement).validity.customError).toBe(false)
  })
})
