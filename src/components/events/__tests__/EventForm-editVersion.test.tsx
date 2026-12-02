import { render } from "@testing-library/react"
import { EventForm } from "@/components/events/EventForm"
import type { ActionResult } from "@/lib/actions/types"

const noopAction = async (): Promise<ActionResult> => undefined

describe("EventForm editVersion token (AUD-4-16)", () => {
  it("emits the hidden input for editVersion 0", () => {
    const { container } = render(<EventForm action={noopAction} defaultValues={{ title: "x", editVersion: 0 }} />)
    const el = container.querySelector('input[name="editVersion"]') as HTMLInputElement | null
    expect(el?.value).toBe("0")
  })
  it("omits it on the create form", () => {
    const { container } = render(<EventForm action={noopAction} />)
    expect(container.querySelector('input[name="editVersion"]')).toBeNull()
  })
})
