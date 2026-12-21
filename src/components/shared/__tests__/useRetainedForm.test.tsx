import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Component, type ReactNode } from "react"
import { useRetainedForm } from "@/components/shared/useRetainedForm"

type R = { error?: string | null } | undefined

class Catch extends Component<{ children: ReactNode; onError: (e: unknown) => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(e: unknown) { this.props.onError(e) }
  render() { return this.state.failed ? <p>boundary</p> : this.props.children }
}

function Form({ action }: Readonly<{ action: (p: R, f: FormData) => Promise<R> }>) {
  const [state, onSubmit] = useRetainedForm(action)
  return (
    <form onSubmit={onSubmit}>
      <input name="x" defaultValue="" aria-label="x" />
      <button type="submit">go</button>
      {state?.error && <p role="alert">{state.error}</p>}
    </form>
  )
}

describe("useRetainedForm", () => {
  it("shows a generic error for an ordinary thrown action and keeps the form", async () => {
    render(<Form action={async () => { throw new Error("boom") }} />)
    fireEvent.change(screen.getByLabelText("x"), { target: { value: "typed" } })
    await act(async () => { fireEvent.click(screen.getByText("go")) })
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong"))
    expect(screen.getByLabelText("x")).toHaveValue("typed")
  })

  it("rethrows a Next redirect so the boundary can navigate instead of showing an error", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const seen: unknown[] = []
    const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/sunday-school/4;307;" })
    render(<Catch onError={(e) => seen.push(e)}><Form action={async () => { throw redirectErr }} /></Catch>)
    await act(async () => { fireEvent.click(screen.getByText("go")) })
    await waitFor(() => expect(screen.getByText("boundary")).toBeInTheDocument())
    expect(seen[0]).toBe(redirectErr)
    expect(screen.queryByRole("alert")).toBeNull()
    spy.mockRestore()
  })
})
