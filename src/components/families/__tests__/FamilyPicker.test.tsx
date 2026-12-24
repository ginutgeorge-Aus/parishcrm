import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { FamilyPicker, familyLabel, filterFamilies } from "@/components/families/FamilyPicker"

const families = [
  { id: 1, name: "Alpha", memberNo: "M001" },
  { id: 2, name: "Beta", memberNo: null },
  { id: 3, name: "Gamma", memberNo: "M042" },
]

describe("filterFamilies / familyLabel", () => {
  it("labels with member number when present", () => {
    expect(familyLabel(families[0])).toBe("Alpha (M001)")
    expect(familyLabel(families[1])).toBe("Beta")
  })
  it("matches name or member number case-insensitively; blank returns all", () => {
    expect(filterFamilies(families, "  ")).toHaveLength(3)
    expect(filterFamilies(families, "BET").map((f) => f.id)).toEqual([2])
    expect(filterFamilies(families, "m042").map((f) => f.id)).toEqual([3])
  })
})

describe("FamilyPicker", () => {
  it("filters as you type and picks a family", async () => {
    const onChange = jest.fn()
    render(<FamilyPicker id="f" families={families} value={null} onChange={onChange} />)
    await userEvent.click(screen.getByRole("combobox"))
    expect(screen.getAllByRole("option")).toHaveLength(3)
    await userEvent.type(screen.getByLabelText("Search families"), "gam")
    expect(screen.getAllByRole("option")).toHaveLength(1)
    await userEvent.click(screen.getByRole("option", { name: /Gamma/ }))
    expect(onChange).toHaveBeenCalledWith(3)
  })

  it("does not match the parentheses of the label, but an exact pasted label still matches", () => {
    expect(filterFamilies(families, "(")).toEqual([])
    expect(filterFamilies(families, "alpha (m001)")).toEqual([families[0]])
  })

  it("matches an exact label despite padded input or a padded stored name", () => {
    expect(filterFamilies(families, "  alpha (m001)  ")).toEqual([families[0]])
    const padded = [{ id: 9, name: "  Delta", memberNo: "M009" }]
    expect(filterFamilies(padded, "delta (m009)")).toEqual(padded)
  })

  it("shows an empty message when nothing matches", async () => {
    render(<FamilyPicker families={families} value={null} onChange={jest.fn()} />)
    await userEvent.click(screen.getByRole("combobox"))
    await userEvent.type(screen.getByLabelText("Search families"), "zzz")
    expect(screen.getByText("No families match.")).toBeInTheDocument()
  })

  it("shows the selected label, a hidden input, and disables excluded ids", async () => {
    const { container } = render(
      <FamilyPicker families={families} value={2} onChange={jest.fn()} name="familyId" disabledIds={[1]} />,
    )
    expect(screen.getByRole("combobox")).toHaveTextContent("Beta")
    expect(container.querySelector('input[name="familyId"]')).toHaveValue("2")
    await userEvent.click(screen.getByRole("combobox"))
    expect(screen.getByRole("option", { name: /Alpha/ })).toBeDisabled()
  })

  it("selects with arrow keys and Enter from the search field, skipping disabled ids", async () => {
    const onChange = jest.fn()
    render(<FamilyPicker families={families} value={null} onChange={onChange} disabledIds={[2]} />)
    await userEvent.click(screen.getByRole("combobox"))
    await userEvent.keyboard("{ArrowDown}{Enter}")
    expect(onChange).toHaveBeenCalledWith(3)
  })

  it("ignores Enter that confirms IME composition", async () => {
    const onChange = jest.fn()
    render(<FamilyPicker families={families} value={null} onChange={onChange} />)
    await userEvent.click(screen.getByRole("combobox"))
    fireEvent.keyDown(screen.getByLabelText("Search families"), { key: "Enter", isComposing: true })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("scrolls the highlighted option into view as arrows move it", async () => {
    const scroll = jest.fn()
    window.HTMLElement.prototype.scrollIntoView = scroll
    render(<FamilyPicker families={families} value={null} onChange={jest.fn()} />)
    await userEvent.click(screen.getByRole("combobox"))
    scroll.mockClear()
    await userEvent.keyboard("{ArrowUp}")
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" })
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole("option", { name: /Gamma/ }))
  })

  it("disables the trigger when disabled", () => {
    render(<FamilyPicker families={families} value={null} onChange={jest.fn()} disabled />)
    expect(screen.getByRole("combobox")).toBeDisabled()
  })
})
