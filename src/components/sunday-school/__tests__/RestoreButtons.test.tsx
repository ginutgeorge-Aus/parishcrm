import { act, fireEvent, render, screen } from "@testing-library/react"

const refresh = jest.fn()
const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push }), unstable_rethrow: jest.fn() }))
jest.mock("@/lib/actions/sundaySchool", () => ({ restoreClass: jest.fn(), undoRollover: jest.fn() }))

import { RestoreClassButton, UndoRolloverButton } from "@/components/sunday-school/RestoreButtons"

const actions = () => jest.requireMock("@/lib/actions/sundaySchool") as { restoreClass: jest.Mock; undoRollover: jest.Mock }
beforeEach(() => jest.clearAllMocks())

async function confirm(trigger: string, confirmLabel: string) {
  fireEvent.click(screen.getByRole("button", { name: trigger }))
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: confirmLabel })) })
}

describe("RestoreClassButton", () => {
  it("restores the class and refreshes on success", async () => {
    actions().restoreClass.mockResolvedValue({ success: "ok" })
    render(<RestoreClassButton classId={7} name="Kindy" />)
    await confirm("Restore", "Restore")
    expect(actions().restoreClass).toHaveBeenCalledWith(7)
    expect(refresh).toHaveBeenCalled()
  })
  it("shows the error and does not refresh when refused", async () => {
    actions().restoreClass.mockResolvedValue({ error: "Year is locked" })
    render(<RestoreClassButton classId={7} name="Kindy" />)
    await confirm("Restore", "Restore")
    expect(await screen.findByText("Year is locked")).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe("UndoRolloverButton", () => {
  it("undoes the rollover and returns to the source year on success", async () => {
    actions().undoRollover.mockResolvedValue({ success: "Removed 3 classes" })
    render(<UndoRolloverButton fromYear={2025} />)
    await confirm("Undo roll over from 2025", "Undo roll over")
    expect(actions().undoRollover).toHaveBeenCalledWith(2025)
    expect(push).toHaveBeenCalledWith("/sunday-school?year=2025")
  })
  it("shows the refusal and stays put", async () => {
    actions().undoRollover.mockResolvedValue({ error: "2026 already has rolls, exams or messages" })
    render(<UndoRolloverButton fromYear={2025} />)
    await confirm("Undo roll over from 2025", "Undo roll over")
    expect(await screen.findByText(/already has rolls/)).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })
})
