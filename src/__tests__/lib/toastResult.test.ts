import { toast } from "sonner"
import { toastResult } from "@/lib/toastResult"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

describe("toastResult", () => {
  beforeEach(() => jest.clearAllMocks())

  it("toasts success text and returns true", () => {
    expect(toastResult({ success: "Done" })).toBe(true)
    expect(toast.success).toHaveBeenCalledWith("Done")
  })

  it("uses the fallback when success text is empty", () => {
    expect(toastResult({ success: "" }, "Saved!")).toBe(true)
    expect(toast.success).toHaveBeenCalledWith("Saved!")
  })

  it("leaves a warning to the inline feedback (no toast) but reports success", () => {
    expect(toastResult({ success: "Saved", warning: "Roster clash" })).toBe(true)
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("does not toast errors (inline FormError owns them)", () => {
    expect(toastResult({ error: "Nope" })).toBe(false)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("does nothing for undefined", () => {
    expect(toastResult(undefined)).toBe(false)
    expect(toast.success).not.toHaveBeenCalled()
  })
})
