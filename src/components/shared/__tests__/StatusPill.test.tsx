import { render, screen } from "@testing-library/react"
import { StatusPill } from "@/components/shared/StatusPill"

describe("StatusPill", () => {
  it("renders its label and defaults to neutral", () => {
    render(<StatusPill>Active</StatusPill>)
    expect(screen.getByText("Active")).toHaveAttribute("data-tone", "neutral")
  })

  it("applies the tone classes", () => {
    render(<StatusPill tone="danger">Locked</StatusPill>)
    const pill = screen.getByText("Locked")
    expect(pill).toHaveAttribute("data-tone", "danger")
    expect(pill.className).toContain("text-destructive")
  })

  it("merges extra classes", () => {
    render(<StatusPill className="ml-2">Pending</StatusPill>)
    expect(screen.getByText("Pending").className).toContain("ml-2")
  })
})
