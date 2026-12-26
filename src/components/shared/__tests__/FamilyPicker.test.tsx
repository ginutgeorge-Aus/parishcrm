/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent } from "@testing-library/react"
import { useState } from "react"
import { FamilyPicker } from "@/components/shared/FamilyPicker"

// jsdom lacks these; cmdk and Radix popper need them.
beforeAll(() => {
  global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  Element.prototype.scrollIntoView = jest.fn()
})

const families = [
  { id: 1, name: "Smith Family", memberNo: "M001" },
  { id: 2, name: "Jones Family", memberNo: null },
  { id: 3, name: "Brown Family", memberNo: "M003" },
]

function Harness({ onChange }: Readonly<{ onChange?: (v: string) => void }>) {
  const [v, setV] = useState("")
  return (
    <form>
      <label htmlFor="fam">Family</label>
      <FamilyPicker id="fam" name="familyId" families={families} value={v} onChange={(x) => { setV(x); onChange?.(x) }} />
    </form>
  )
}

function open() {
  fireEvent.click(screen.getByRole("combobox", { name: "Family" }))
}

test("lists all families when opened and keeps the label association", () => {
  render(<Harness />)
  open()
  expect(screen.getAllByRole("option")).toHaveLength(3)
})

test("filters by name", () => {
  render(<Harness />)
  open()
  fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: "jones" } })
  const opts = screen.getAllByRole("option")
  expect(opts).toHaveLength(1)
  expect(opts[0]).toHaveTextContent("Jones Family")
})

test("filters by member number", () => {
  render(<Harness />)
  open()
  fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: "M003" } })
  const opts = screen.getAllByRole("option")
  expect(opts).toHaveLength(1)
  expect(opts[0]).toHaveTextContent("Brown Family (M003)")
})

test("selecting calls onChange, shows the label and posts familyId", () => {
  const onChange = jest.fn()
  const { container } = render(<Harness onChange={onChange} />)
  open()
  fireEvent.click(screen.getByText("Smith Family (M001)"))
  expect(onChange).toHaveBeenCalledWith("1")
  expect(screen.getByRole("combobox", { name: "Family" })).toHaveTextContent("Smith Family (M001)")
  expect(container.querySelector('input[name="familyId"]')).toHaveValue("1")
})

test("shows empty state when nothing matches", () => {
  render(<Harness />)
  open()
  fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: "zzzz" } })
  expect(screen.getByText("No family found.")).toBeInTheDocument()
})
