import { render, screen } from "@testing-library/react"
import { ListCount } from "@/components/shared/ListCount"

describe("ListCount", () => {
  it("shows only the total when nothing is filtered", () => {
    render(<ListCount shown={12} total={12} noun="person" pluralNoun="people" />)
    expect(screen.getByRole("status")).toHaveTextContent("12 people")
  })

  it("shows n of N when a filter hides rows", () => {
    render(<ListCount shown={3} total={12} noun="person" pluralNoun="people" />)
    expect(screen.getByRole("status")).toHaveTextContent("3 of 12 people")
  })

  it("uses the singular for a total of 1 and defaults the plural to noun + s", () => {
    const { rerender } = render(<ListCount shown={1} total={1} noun="user" />)
    expect(screen.getByRole("status")).toHaveTextContent("1 user")
    rerender(<ListCount shown={0} total={4} noun="user" />)
    expect(screen.getByRole("status")).toHaveTextContent("0 of 4 users")
  })
})
