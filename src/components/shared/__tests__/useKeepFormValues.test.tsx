import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { useKeepFormValues } from "../useKeepFormValues"
import { FormError } from "../FormError"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

type Result = { error?: string | null; success?: string | null; warning?: string | null } | undefined

/** Test form wired like the settings forms: keeps typed text on error and focuses the error box. */
function Harness({ action }: Readonly<{ action: (prev: Result, fd: FormData) => Promise<Result> }>) {
  const [state, formAction, , keep, , errorSeq] = useKeepFormValues(action)
  return (
    <form action={formAction}>
      <input aria-label="Name" name="name" defaultValue={keep("name", "saved")} />
      <FormError error={state?.error} errorKey={errorSeq} />
      <p data-testid="warning">{state?.warning}</p>
      <button type="submit">Save</button>
    </form>
  )
}

describe("useKeepFormValues", () => {
  beforeEach(() => jest.clearAllMocks())

  it("keeps the submitted value and focuses the error after a rejected save", async () => {
    const action = jest.fn().mockResolvedValue({ error: "Bad name" })
    render(<Harness action={action} />)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "typed" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Bad name")
    await waitFor(() => {
      expect(screen.getByLabelText("Name")).toHaveValue("typed")
      expect(alert).toHaveFocus()
    })
  })

  it("toasts a plain success", async () => {
    const action = jest.fn().mockResolvedValue({ success: "Saved" })
    render(<Harness action={action} />)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved"))
  })

  it("does not toast a rejected save", async () => {
    const action = jest.fn().mockResolvedValue({ error: "Bad name" })
    render(<Harness action={action} />)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await screen.findByRole("alert")
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("does not toast a success that carries a warning", async () => {
    const action = jest.fn().mockResolvedValue({ success: "Saved", warning: "Check this" })
    render(<Harness action={action} />)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(action).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent("Check this"))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("re-focuses an identical repeated error", async () => {
    const action = jest.fn().mockResolvedValue({ error: "Bad name" })
    render(<Harness action={action} />)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    const alert = await screen.findByRole("alert")
    await waitFor(() => expect(alert).toHaveFocus())
    ;(alert as HTMLElement).blur()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus())
  })
})
