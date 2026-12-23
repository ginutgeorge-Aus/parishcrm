import { render, screen, fireEvent } from "@testing-library/react"
import { EventForm } from "@/components/events/EventForm"
import type { ActionResult } from "@/lib/actions/types"

const noopAction = async (_prev: ActionResult): Promise<ActionResult> => undefined

it("uses sentence case for the submit button", () => {
  render(<EventForm action={noopAction} />)
  expect(screen.getByRole("button", { name: "Save event" })).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Save Event" })).toBeNull()
})

it("lets the organiser type an optional bank account name", () => {
  render(<EventForm action={noopAction} defaultValues={{ bankBsb: "012-345", bankAccount: "99887766" }} />)
  const input = screen.getByLabelText("Account name (optional)") as HTMLInputElement
  expect(input.value).toBe("")
  fireEvent.change(input, { target: { value: "Parish Events" } })
  expect(input.value).toBe("Parish Events")
})
