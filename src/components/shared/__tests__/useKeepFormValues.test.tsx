import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { useKeepFormValues } from "../useKeepFormValues"
import { FormError } from "../FormError"

type Result = { error?: string | null; success?: string | null } | undefined

/** Test form wired like the settings forms: keeps typed text on error and focuses the error box. */
function Harness({ action }: Readonly<{ action: (prev: Result, fd: FormData) => Promise<Result> }>) {
  const [state, formAction, , keep, , errorSeq] = useKeepFormValues(action)
  return (
    <form action={formAction}>
      <input aria-label="Name" name="name" defaultValue={keep("name", "saved")} />
      <FormError error={state?.error} errorKey={errorSeq} />
      <button type="submit">Save</button>
    </form>
  )
}

describe("useKeepFormValues", () => {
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
