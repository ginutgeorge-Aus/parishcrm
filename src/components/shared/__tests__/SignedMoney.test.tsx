import { render, screen } from "@testing-library/react"
import { SignedMoney } from "@/components/shared/SignedMoney"

describe("SignedMoney", () => {
  it("shows income with a plus in the income colour", () => {
    render(<SignedMoney type="INCOME" amount={1234.5} />)
    const el = screen.getByText("+$1,234.50")
    expect(el).toHaveAttribute("data-tone", "income")
    expect(el.className).toContain("text-income")
    expect(el.className).toContain("whitespace-nowrap")
  })

  it("shows expense with a minus in the expense colour", () => {
    render(<SignedMoney type="EXPENSE" amount={20} className="shrink-0" />)
    const el = screen.getByText("-$20.00")
    expect(el.className).toContain("text-expense")
    expect(el.className).toContain("shrink-0")
  })

  it("never double-signs a negative amount", () => {
    render(<SignedMoney type="EXPENSE" amount={-5} />)
    expect(screen.getByText("-$5.00")).toBeInTheDocument()
  })

  it("shows a negative INCOME (refund) as money out", () => {
    render(<SignedMoney type="INCOME" amount={-5} />)
    const el = screen.getByText("-$5.00")
    expect(el).toHaveAttribute("data-tone", "expense")
  })
})
