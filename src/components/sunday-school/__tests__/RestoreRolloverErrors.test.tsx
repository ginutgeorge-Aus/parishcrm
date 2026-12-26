/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh }) }))
jest.mock("@/lib/actions/sundaySchool", () => ({
  restoreClass: jest.fn(),
  previewRollover: jest.fn(),
  rolloverYear: jest.fn(),
}))
jest.mock("@/lib/actions/sundaySchoolExam", () => ({ restoreExam: jest.fn() }))

import { RestoreButton } from "@/components/sunday-school/RestoreButton"
import { RolloverButton } from "@/components/sunday-school/RolloverButton"
import { restoreClass, previewRollover } from "@/lib/actions/sundaySchool"
import { restoreExam } from "@/lib/actions/sundaySchoolExam"

beforeEach(() => jest.clearAllMocks())

describe("RestoreButton", () => {
  it("refreshes on success", async () => {
    ;(restoreClass as jest.Mock).mockResolvedValue(undefined)
    render(<RestoreButton kind="class" id={3} />)
    fireEvent.click(screen.getByRole("button", { name: "Restore" }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it("shows a retry message when the action rejects", async () => {
    ;(restoreExam as jest.Mock).mockRejectedValue(new Error("network"))
    render(<RestoreButton kind="exam" id={9} />)
    fireEvent.click(screen.getByRole("button", { name: "Restore" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not restore")
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe("RolloverButton preview", () => {
  it("shows a retry message when the preview rejects", async () => {
    ;(previewRollover as jest.Mock).mockRejectedValue(new Error("network"))
    render(<RolloverButton fromYear={2026} classCount={2} />)
    fireEvent.click(screen.getByRole("button", { name: "Preview roll over to 2027" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the preview")
  })
})
