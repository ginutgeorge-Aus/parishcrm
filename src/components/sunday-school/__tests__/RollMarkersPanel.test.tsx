import { render, screen } from "@testing-library/react"

jest.mock("@/lib/actions/sundaySchoolAttendance", () => ({ addRollMarker: jest.fn(), removeRollMarker: jest.fn() }))
jest.mock("@/lib/actions/sundaySchoolTeacherLink", () => ({ linkLoginToPerson: jest.fn() }))

import { RollMarkersPanel } from "@/components/sunday-school/RollMarkersPanel"

const markers = [{ id: 1, name: "Volunteer One", email: "volunteer@example.com", active: true, personId: null, warning: null as string | null }]
const assignable = [{ id: 2, name: "Volunteer Two", email: "volunteer2@example.com" }]

describe("RollMarkersPanel", () => {
  it("offers remove and add while editable", () => {
    render(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} />)
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add" })).toBeInTheDocument()
  })
  it("lists assignments without remove/add when read-only (locked year)", () => {
    render(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} readOnly />)
    expect(screen.getByText(/Volunteer One/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull()
    expect(screen.queryByText(/No unassigned Teacher logins/)).toBeNull()
  })
  it("AUD-5-30: keeps Remove on a closed class when removable, without add or person link", () => {
    render(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} people={[{ id: 7, name: "Tina Teacher" }]} readOnly removable />)
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull()
    expect(screen.queryByLabelText("Person record for Volunteer One")).toBeNull()
  })
  it("shows the clearance warning but still lists the marker (warn, never block)", () => {
    const warned = [{ ...markers[0], warning: "Working With Children Check has expired." }]
    render(<RollMarkersPanel classId={1} markers={warned} assignable={assignable} />)
    expect(screen.getByRole("alert")).toHaveTextContent("Working With Children Check has expired.")
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument()
  })
  it("hides the person link for an inactive unlinked marker, keeps it when linked (to unlink)", () => {
    const people = [{ id: 7, name: "Tina Teacher" }]
    const { rerender } = render(<RollMarkersPanel classId={1} markers={[{ ...markers[0], active: false }]} assignable={assignable} people={people} />)
    expect(screen.queryByLabelText("Person record for Volunteer One")).toBeNull()
    rerender(<RollMarkersPanel classId={1} markers={[{ ...markers[0], active: false, personId: 7 }]} assignable={assignable} people={people} />)
    expect(screen.getByLabelText("Person record for Volunteer One")).toBeInTheDocument()
  })
  it("offers the person link only when people are supplied and editable", () => {
    const people = [{ id: 7, name: "Tina Teacher" }]
    const { rerender } = render(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} people={people} />)
    expect(screen.getByLabelText("Person record for Volunteer One")).toBeInTheDocument()
    rerender(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} people={people} readOnly />)
    expect(screen.queryByLabelText("Person record for Volunteer One")).toBeNull()
  })
  it("shows a marker's own linked person even when not in the shared options (live but untagged, or archived)", () => {
    const people = [{ id: 7, name: "Tina Teacher" }]
    const linked = { ...markers[0], personId: 9, linkedPerson: { id: 9, name: "Una Untagged" } }
    render(<RollMarkersPanel classId={1} markers={[linked]} assignable={assignable} people={people} />)
    expect(screen.getByLabelText("Person record for Volunteer One")).toHaveTextContent("Una Untagged")
  })
  it("shows each marker's linked person only in its own selector, even with an empty shared list", () => {
    const one = { ...markers[0], personId: 9, linkedPerson: { id: 9, name: "Una Untagged" } }
    const two = { id: 3, name: "Volunteer Three", email: "volunteer3@example.com", active: true, personId: 11, warning: null as string | null, linkedPerson: { id: 11, name: "Ari Archived" } }
    render(<RollMarkersPanel classId={1} markers={[one, two]} assignable={assignable} people={[]} />)
    const first = screen.getByLabelText("Person record for Volunteer One")
    const second = screen.getByLabelText("Person record for Volunteer Three")
    expect(first).toHaveTextContent("Una Untagged")
    expect(first).not.toHaveTextContent("Ari Archived")
    expect(second).toHaveTextContent("Ari Archived")
    expect(second).not.toHaveTextContent("Una Untagged")
  })
  it("still hides the selector when there are no people and no linked person", () => {
    render(<RollMarkersPanel classId={1} markers={markers} assignable={assignable} people={[]} />)
    expect(screen.queryByLabelText("Person record for Volunteer One")).toBeNull()
  })
})
