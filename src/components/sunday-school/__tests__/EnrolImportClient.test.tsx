import { render, screen, fireEvent, waitFor } from "@testing-library/react"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: jest.fn() }) }))
jest.mock("@/lib/actions/sundaySchoolImport", () => ({ previewEnrolmentImport: jest.fn(), commitEnrolmentImport: jest.fn() }))

import { EnrolImportClient } from "@/components/sunday-school/EnrolImportClient"
import { previewEnrolmentImport, commitEnrolmentImport } from "@/lib/actions/sundaySchoolImport"

const preview = previewEnrolmentImport as jest.Mock
const commit = commitEnrolmentImport as jest.Mock
const row = (n: number, status: string, message = "") => ({ row: n, student: `Kid${n}`, familyName: "Smith", className: "Kindy", status, message })
const pick = (name = "e.csv") => {
  const input = screen.getByLabelText("CSV file") as HTMLInputElement
  fireEvent.change(input, { target: { files: [new File(["x"], name, { type: "text/csv" })] } })
}
const check = () => {
  pick()
  fireEvent.click(screen.getByRole("button", { name: "Check file" }))
}

beforeEach(() => jest.clearAllMocks())

describe("EnrolImportClient", () => {
  it("disables Check until a file is chosen, then shows its name", () => {
    render(<EnrolImportClient year={2026} />)
    expect(screen.getByText("No file chosen")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Check file" })).toBeDisabled()
    pick("kids.csv")
    expect(screen.getByText("kids.csv")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Check file" })).toBeEnabled()
  })

  it("previews rows and commits the checked file, then navigates to the class list", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "enrol"), row(3, "move"), row(4, "unchanged")], parseErrors: [], errorCount: 0 } })
    commit.mockResolvedValue({ success: "Enrolled 1, moved 1, unchanged 1" })
    render(<EnrolImportClient year={2026} />)
    check()
    const btn = await screen.findByRole("button", { name: "Import 2 enrolments" })
    expect(preview).toHaveBeenCalledWith(2026, expect.any(FormData))
    expect(screen.getAllByText("Already in class").length).toBeGreaterThan(0)
    fireEvent.click(btn)
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/sunday-school?year=2026&imported=${encodeURIComponent("Enrolled 1, moved 1, unchanged 1")}`))
    expect((commit.mock.calls[0][1] as FormData).get("file")).toBeInstanceOf(File)
  })

  it("uses singular wording for one enrolment", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "enrol")], parseErrors: [], errorCount: 0 } })
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByRole("button", { name: "Import 1 enrolment" })).toBeInTheDocument()
  })

  it("blocks the import when any row has an error", async () => {
    preview.mockResolvedValue({
      preview: { rows: [row(2, "enrol"), row(3, "error", "Unknown class")], parseErrors: [{ row: 5, message: "Bad row" }, { row: 0, message: "File problem" }], errorCount: 1 },
    })
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByText(/1 error\. Fix the file/)).toBeInTheDocument()
    expect(screen.getByText("Row 5: Bad row")).toBeInTheDocument()
    expect(screen.getByText("File problem")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Import \d/ })).toBeNull()
  })

  it("pluralises the error count", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "error", "a"), row(3, "error", "b")], parseErrors: [], errorCount: 2 } })
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByText(/2 errors\. Fix the file/)).toBeInTheDocument()
  })

  it("shows Nothing to change, disabled, when every row is unchanged", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "unchanged")], parseErrors: [], errorCount: 0 } })
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByRole("button", { name: "Nothing to change" })).toBeDisabled()
  })

  it("shows a server error from preview and no preview rows", async () => {
    preview.mockResolvedValue({ error: "Locked year" })
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByText("Locked year")).toBeInTheDocument()
    expect(screen.queryByText("Kid2")).toBeNull()
  })

  it("shows a generic error when preview throws", async () => {
    preview.mockRejectedValue(new Error("boom"))
    render(<EnrolImportClient year={2026} />)
    check()
    expect(await screen.findByText("Unexpected error. Please try again.")).toBeInTheDocument()
  })

  it("shows commit errors and does not navigate", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "enrol")], parseErrors: [], errorCount: 0 } })
    commit.mockResolvedValue({ error: "Someone else just changed these enrolments — try again" })
    render(<EnrolImportClient year={2026} />)
    check()
    fireEvent.click(await screen.findByRole("button", { name: "Import 1 enrolment" }))
    expect(await screen.findByText(/Someone else just changed/)).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })

  it("shows a generic error when commit throws", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "enrol")], parseErrors: [], errorCount: 0 } })
    commit.mockRejectedValue(new Error("boom"))
    render(<EnrolImportClient year={2026} />)
    check()
    fireEvent.click(await screen.findByRole("button", { name: "Import 1 enrolment" }))
    expect(await screen.findByText("Unexpected error. Please try again.")).toBeInTheDocument()
  })

  it("clears the preview when a new file is picked", async () => {
    preview.mockResolvedValue({ preview: { rows: [row(2, "enrol")], parseErrors: [], errorCount: 0 } })
    render(<EnrolImportClient year={2026} />)
    check()
    await screen.findByRole("button", { name: "Import 1 enrolment" })
    pick("other.csv")
    expect(screen.queryByRole("button", { name: /Import \d/ })).toBeNull()
  })

  it("downloads the sample CSV", () => {
    const create = jest.fn(() => "blob:x")
    const revoke = jest.fn()
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke })
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    jest.useFakeTimers()
    render(<EnrolImportClient year={2026} />)
    fireEvent.click(screen.getByRole("button", { name: "Download sample" }))
    expect(create).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(60_000)
    expect(revoke).toHaveBeenCalledWith("blob:x")
    jest.useRealTimers()
    click.mockRestore()
  })
})
