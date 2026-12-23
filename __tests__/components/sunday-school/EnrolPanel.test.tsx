import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react"

jest.mock("@/lib/actions/sundaySchool", () => ({
  enrolChildren: jest.fn().mockResolvedValue({ success: "Enrolled 2" }),
  unenrolChild: jest.fn().mockResolvedValue(undefined),
  searchEnrolCandidates: jest.fn(),
}))

import { EnrolPanel } from "@/components/sunday-school/EnrolPanel"
import { enrolChildren, unenrolChild, searchEnrolCandidates } from "@/lib/actions/sundaySchool"

const enrolled = [{ id: 1, name: "Test Child", familyName: "Sample" }]
const people = [
  { id: 2, name: "Amy Brown", familyName: "Brown", isChild: true, currentClass: null },
  { id: 3, name: "Ben Brown", familyName: "Brown", isChild: true, currentClass: "Years 3–4" },
]

/** Type a query and press Search. */
async function search(q: string) {
  fireEvent.change(screen.getByLabelText("Search people"), { target: { value: q } })
  fireEvent.click(screen.getByRole("button", { name: "Search" }))
  await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalled())
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(searchEnrolCandidates as jest.Mock).mockResolvedValue({ people })
})

describe("EnrolPanel", () => {
  it("lists enrolled children with a Remove control", () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    expect(screen.getByRole("link", { name: "Test Child" })).toHaveAttribute("href", "/people/1")
    expect(screen.getByRole("button", { name: "Remove Test Child" })).toBeInTheDocument()
  })

  it("lists nobody and does not search until the user searches", () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    expect(searchEnrolCandidates).not.toHaveBeenCalled()
    expect(screen.getByText(/at least 2 letters/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled()
  })

  it("searches on the server, children only by default", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    expect(searchEnrolCandidates).toHaveBeenCalledWith(9, "brown", true)
    expect(await screen.findByLabelText(/Amy Brown/)).toBeInTheDocument()
  })

  it("re-runs the search when Children only is unticked", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(screen.getByLabelText("Children only"))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenLastCalledWith(9, "brown", false))
  })

  it("clears unticked old-filter results at once when Children only changes, keeping ticks", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(await screen.findByLabelText(/Amy Brown/))
    let release: (v: unknown) => void = () => {}
    ;(searchEnrolCandidates as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r }))
    fireEvent.click(screen.getByLabelText("Children only"))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalledTimes(2))
    expect(screen.queryByLabelText(/Ben Brown/)).not.toBeInTheDocument()
    expect(screen.getByLabelText(/Amy Brown/)).toBeChecked()
    await act(async () => { release({ people: [people[1]] }) })
    expect(await screen.findByLabelText(/Ben Brown/)).toBeInTheDocument()
  })

  it("flags a candidate already in another class", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    expect(await screen.findByText("in Years 3–4 — will move")).toBeInTheDocument()
  })

  it("shows no matches", async () => {
    ;(searchEnrolCandidates as jest.Mock).mockResolvedValue({ people: [] })
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("zzz")
    expect(await screen.findByText("No matching people.")).toBeInTheDocument()
  })

  it("shows a search error from the server and a thrown one", async () => {
    ;(searchEnrolCandidates as jest.Mock).mockResolvedValueOnce({ error: "Too many searches" })
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    expect(await screen.findByText("Too many searches")).toBeInTheDocument()
    ;(searchEnrolCandidates as jest.Mock).mockRejectedValueOnce(new Error("net"))
    // The button reads "Searching…" until the first search settles.
    fireEvent.click(await screen.findByRole("button", { name: "Search" }))
    expect(await screen.findByText(/Search failed/)).toBeInTheDocument()
  })

  it("enrols the ticked candidates in one call", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(await screen.findByLabelText(/Amy Brown/))
    fireEvent.click(screen.getByLabelText(/Ben Brown/))
    fireEvent.click(screen.getByRole("button", { name: "Enrol 2" }))
    await waitFor(() => expect(enrolChildren).toHaveBeenCalledTimes(1))
    expect(enrolChildren).toHaveBeenCalledWith(9, [2, 3])
    expect(await screen.findByText("Enrolled 2")).toBeInTheDocument()
  })

  it("keeps a ticked person when a later search no longer returns them", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(await screen.findByLabelText(/Amy Brown/))
    ;(searchEnrolCandidates as jest.Mock).mockResolvedValueOnce({ people: [] })
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "other" } })
    fireEvent.click(await screen.findByRole("button", { name: "Search" }))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalledTimes(2))
    expect(await screen.findByLabelText(/Amy Brown/)).toBeChecked()
    expect(screen.getByRole("button", { name: "Enrol 1" })).toBeInTheDocument()
  })

  it("ignores a slow earlier search that returns after a newer one", async () => {
    let releaseSlow: (v: unknown) => void = () => {}
    ;(searchEnrolCandidates as jest.Mock)
      .mockImplementationOnce(() => new Promise((r) => { releaseSlow = r }))
      .mockResolvedValueOnce({ people: [people[1]] })
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "amy" } })
    fireEvent.submit(screen.getByRole("search"))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "ben" } })
    fireEvent.submit(screen.getByRole("search"))
    expect(await screen.findByLabelText(/Ben Brown/)).toBeInTheDocument()
    await act(async () => { releaseSlow({ people: [people[0]] }) })
    expect(screen.queryByLabelText(/Amy Brown/)).not.toBeInTheDocument()
    expect(screen.getByLabelText(/Ben Brown/)).toBeInTheDocument()
  })

  it("drops the previous results when the next search fails", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    expect(await screen.findByLabelText(/Amy Brown/)).toBeInTheDocument()
    ;(searchEnrolCandidates as jest.Mock).mockResolvedValueOnce({ error: "Too many searches." })
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "other" } })
    fireEvent.click(screen.getByRole("button", { name: "Search" }))
    expect(await screen.findByText("Too many searches.")).toBeInTheDocument()
    expect(screen.queryByLabelText(/Amy Brown/)).not.toBeInTheDocument()
  })

  it("drops a search still running when Children only changes, and searches again with the new value", async () => {
    let releaseSlow: (v: unknown) => void = () => {}
    ;(searchEnrolCandidates as jest.Mock)
      .mockImplementationOnce(() => new Promise((r) => { releaseSlow = r }))
      .mockResolvedValueOnce({ people: [people[1]] })
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "brown" } })
    fireEvent.submit(screen.getByRole("search"))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByLabelText("Children only")) // off while the first search is in flight
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenLastCalledWith(9, "brown", false))
    expect(await screen.findByLabelText(/Ben Brown/)).toBeInTheDocument()
    await act(async () => { releaseSlow({ people: [people[0]] }) })
    expect(screen.queryByLabelText(/Amy Brown/)).not.toBeInTheDocument()
  })

  it("drops a search still running when the enrolment succeeds", async () => {
    let releaseSlow: (v: unknown) => void = () => {}
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(await screen.findByLabelText(/Amy Brown/))
    ;(searchEnrolCandidates as jest.Mock).mockImplementationOnce(() => new Promise((r) => { releaseSlow = r }))
    fireEvent.submit(screen.getByRole("search"))
    await waitFor(() => expect(searchEnrolCandidates).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole("button", { name: "Enrol 1" }))
    expect(await screen.findByText("Enrolled 2")).toBeInTheDocument()
    await act(async () => { releaseSlow({ people: [people[1]] }) })
    expect(screen.queryByLabelText(/Ben Brown/)).not.toBeInTheDocument()
  })

  it("removes a child after confirming", async () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove Test Child" }))
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(unenrolChild).toHaveBeenCalledWith(9, 1))
  })

  it("shows an error when the enrol call rejects", async () => {
    ;(enrolChildren as jest.Mock).mockRejectedValueOnce(new Error("network"))
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly={false} />)
    await search("brown")
    fireEvent.click(await screen.findByLabelText(/Amy Brown/))
    fireEvent.click(screen.getByRole("button", { name: "Enrol 1" }))
    expect(await screen.findByText(/Could not enrol/)).toBeInTheDocument()
  })

  it("hides every control when read-only", () => {
    render(<EnrolPanel classId={9} enrolled={enrolled} readOnly />)
    expect(screen.getByText("Test Child")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Search people")).not.toBeInTheDocument()
  })
})
