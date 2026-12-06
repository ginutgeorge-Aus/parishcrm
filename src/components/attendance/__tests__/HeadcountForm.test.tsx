import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HeadcountForm } from "../HeadcountForm"

jest.mock("@/lib/actions/attendance", () => ({
  saveHeadcount: jest.fn(),
  deleteHeadcount: jest.fn(),
  getHeadcount: jest.fn(),
}))

import { deleteHeadcount, getHeadcount, saveHeadcount } from "@/lib/actions/attendance"

const save = saveHeadcount as jest.Mock
const del = deleteHeadcount as jest.Mock
const get = getHeadcount as jest.Mock

const types = [
  { id: 1, name: "Sunday Service" },
  { id: 2, name: "Evening" },
]
const rows = [
  { id: 7, date: "2026-11-08", serviceTypeId: 2, serviceTypeName: "Evening", adults: 30, children: 4, notes: "wet day" },
  { id: 6, date: "2026-11-08", serviceTypeId: 1, serviceTypeName: "Sunday Service", adults: 80, children: 20, notes: null },
]

beforeEach(() => {
  jest.clearAllMocks()
  save.mockResolvedValue(undefined)
  del.mockResolvedValue(undefined)
  get.mockResolvedValue({ row: null })
})

describe("HeadcountForm", () => {
  it("defaults the date to today and shows a live total", async () => {
    render(<HeadcountForm serviceTypes={types} rows={[]} today="2026-11-12" />)
    expect(screen.getByLabelText("Service date")).toHaveValue("2026-11-12")
    expect(screen.getByTestId("total")).toHaveTextContent("0")
    await userEvent.click(screen.getByRole("button", { name: "Increase Adults" }))
    await userEvent.click(screen.getByRole("button", { name: "Increase Adults" }))
    await userEvent.click(screen.getByRole("button", { name: "Increase Children" }))
    expect(screen.getByTestId("total")).toHaveTextContent("3")
  })

  it("submits saveHeadcount with the entered values", async () => {
    render(<HeadcountForm serviceTypes={types} rows={[]} today="2026-11-12" />)
    await userEvent.selectOptions(screen.getByLabelText("Service"), "2")
    const adults = screen.getByLabelText("Adults")
    await userEvent.clear(adults)
    await userEvent.type(adults, "45")
    await userEvent.click(screen.getByRole("button", { name: "Increase Children" }))
    await userEvent.click(screen.getByRole("button", { name: "Save headcount" }))
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        date: "2026-11-12",
        serviceTypeId: 2,
        adults: 45,
        children: 1,
        notes: "",
      }),
    )
    expect(await screen.findByRole("status")).toHaveTextContent("Saved")
  })

  it("shows the action error", async () => {
    save.mockResolvedValue({ error: "Date cannot be in the future" })
    render(<HeadcountForm serviceTypes={types} rows={[]} today="2026-11-12" />)
    await userEvent.click(screen.getByRole("button", { name: "Save headcount" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Date cannot be in the future")
  })

  it("pre-fills counts when the date + service already has a row (edit mode)", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-08" />)
    // default service is the first active type (id 1) on 2026-11-08 -> row 6
    expect(screen.getByLabelText("Adults")).toHaveValue("80")
    expect(screen.getByLabelText("Children")).toHaveValue("20")
    expect(screen.getByText(/editing an existing headcount/i)).toBeInTheDocument()
    get.mockResolvedValue({ row: rows[0] })
    await userEvent.selectOptions(screen.getByLabelText("Service"), "2")
    await waitFor(() => expect(screen.getByLabelText("Adults")).toHaveValue("30"))
    expect(get).toHaveBeenCalledWith("2026-11-08", 2)
    expect(screen.getByLabelText("Notes")).toHaveValue("wet day")
  })

  it("loads a row older than the recent list via the server lookup and shows the banner", async () => {
    const old = { id: 3, date: "2025-01-05", serviceTypeId: 1, serviceTypeName: "Sunday Service", adults: 55, children: 9, notes: null }
    get.mockResolvedValue({ row: old })
    render(<HeadcountForm serviceTypes={types} rows={[]} today="2026-11-12" />)
    const date = screen.getByLabelText("Service date")
    await userEvent.clear(date)
    await userEvent.type(date, "2025-01-05")
    await waitFor(() => expect(screen.getByLabelText("Adults")).toHaveValue("55"))
    expect(get).toHaveBeenLastCalledWith("2025-01-05", 1)
    expect(screen.getByText(/editing an existing headcount/i)).toBeInTheDocument()
  })

  it("resets the form and drops the banner after deleting the loaded row", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-08" />)
    expect(screen.getByLabelText("Adults")).toHaveValue("80")
    await userEvent.click(screen.getAllByRole("button", { name: /^Delete Sunday Service/ })[0])
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }))
    await waitFor(() => expect(del).toHaveBeenCalledWith(6))
    await waitFor(() => expect(screen.getByLabelText("Adults")).toHaveValue("0"))
    expect(screen.queryByText(/editing an existing headcount/i)).not.toBeInTheDocument()
  })

  it("shows a notes confidentiality hint", () => {
    render(<HeadcountForm serviceTypes={types} rows={[]} today="2026-11-12" />)
    expect(screen.getByText(/notes are not confidential/i)).toBeInTheDocument()
  })

  it("resets counts to 0 when switching to a pair with no row", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-08" />)
    const date = screen.getByLabelText("Service date")
    await userEvent.clear(date)
    await userEvent.type(date, "2026-11-01")
    expect(screen.getByLabelText("Adults")).toHaveValue("0")
    expect(screen.queryByText(/editing an existing headcount/i)).not.toBeInTheDocument()
  })

  it("shows an empty state, not a form, with no active service types", () => {
    render(<HeadcountForm serviceTypes={[]} rows={[]} today="2026-11-12" />)
    expect(screen.getByText(/no active services/i)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Save headcount" })).not.toBeInTheDocument()
  })

  it("edit on a recent row loads it into the form", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-12" />)
    expect(screen.getByLabelText("Adults")).toHaveValue("0")
    await userEvent.click(screen.getAllByRole("button", { name: /^Edit Evening/ })[0])
    expect(screen.getByLabelText("Service date")).toHaveValue("2026-11-08")
    expect(screen.getByLabelText("Adults")).toHaveValue("30")
  })

  it("cannot edit a row of a deactivated service type (delete still works)", async () => {
    const old = { id: 9, date: "2026-10-04", serviceTypeId: 99, serviceTypeName: "Old Mass", adults: 9, children: 1, notes: null }
    render(<HeadcountForm serviceTypes={types} rows={[old, ...rows]} today="2026-11-12" />)
    for (const b of screen.getAllByRole("button", { name: /^Edit Old Mass/ })) expect(b).toBeDisabled()
    for (const b of screen.getAllByRole("button", { name: /^Delete Old Mass/ })) expect(b).toBeEnabled()
    expect(screen.getAllByRole("button", { name: /^Edit Evening/ })[0]).toBeEnabled()
  })

  it("delete asks to confirm, then calls deleteHeadcount", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-12" />)
    await userEvent.click(screen.getAllByRole("button", { name: /^Delete Evening/ })[0])
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument()
    expect(del).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(del).toHaveBeenCalledWith(7))
  })

  it("delete does nothing when not confirmed", async () => {
    render(<HeadcountForm serviceTypes={types} rows={rows} today="2026-11-12" />)
    await userEvent.click(screen.getAllByRole("button", { name: /^Delete Evening/ })[0])
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }))
    expect(del).not.toHaveBeenCalled()
  })
})
