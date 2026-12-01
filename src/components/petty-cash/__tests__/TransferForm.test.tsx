import { render, screen, fireEvent, act } from "@testing-library/react"
import { TransferForm } from "@/components/petty-cash/TransferForm"

jest.mock("next/navigation", () => ({ useRouter: () => ({ back: jest.fn() }) }))

const noop = async () => undefined
const imported = [{ id: 7, date: "2026-07-31", amount: "50.00", description: "Cash deposit" }]

test("hides the picker when there are no imported deposits", () => {
  render(<TransferForm action={noop} maxAmount={100} />)
  expect(screen.queryByLabelText(/imported bank deposit/i)).not.toBeInTheDocument()
})

test("picking an imported deposit prefills and locks date + amount", () => {
  render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  fireEvent.change(screen.getByLabelText(/imported bank deposit/i), { target: { value: "7" } })
  const date = screen.getByLabelText(/transfer date/i) as HTMLInputElement
  const amount = screen.getByLabelText(/amount deposited/i) as HTMLInputElement
  expect(date.value).toBe("2026-07-31")
  expect(amount.value).toBe("50.00")
  expect(date).toHaveAttribute("readonly")
  expect(amount).toHaveAttribute("readonly")
})

test("clearing the pick makes fields editable again", () => {
  render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  const select = screen.getByLabelText(/imported bank deposit/i)
  fireEvent.change(select, { target: { value: "7" } })
  fireEvent.change(select, { target: { value: "" } })
  expect(screen.getByLabelText(/amount deposited/i)).not.toHaveAttribute("readonly")
})

test("choosing None after a pick restores the manually entered date and amount", () => {
  render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  const select = screen.getByLabelText(/imported bank deposit/i)
  const date = screen.getByLabelText(/transfer date/i) as HTMLInputElement
  const amount = screen.getByLabelText(/amount deposited/i) as HTMLInputElement
  fireEvent.change(date, { target: { value: "2026-06-01" } })
  fireEvent.change(amount, { target: { value: "12.50" } })
  fireEvent.change(select, { target: { value: "7" } })
  expect(date.value).toBe("2026-07-31")
  fireEvent.change(select, { target: { value: "" } })
  expect(amount.value).toBe("12.50")
  expect(date.value).toBe("2026-06-01")
  expect(date).not.toHaveAttribute("readonly")
  expect(amount).not.toHaveAttribute("readonly")
})

test("submits the picked id via a hidden input that survives a form reset", () => {
  const { container } = render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  fireEvent.change(screen.getByLabelText(/imported bank deposit/i), { target: { value: "7" } })
  const hidden = container.querySelector('input[name="importedTransactionId"]') as HTMLInputElement
  expect(hidden.type).toBe("hidden")
  expect(hidden.value).toBe("7")
  // React 19 resets the form after a failed action; state (not the DOM) must carry the id.
  container.querySelector("form")!.reset()
  expect(hidden.value).toBe("7")
  expect(screen.getByLabelText(/imported bank deposit/i)).not.toHaveAttribute("name")
})

test("shows a truncation notice only when the list was capped", () => {
  const { rerender } = render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  expect(screen.queryByText(/older ones are not listed/i)).not.toBeInTheDocument()
  rerender(<TransferForm action={noop} maxAmount={100} imported={imported} importedTruncated />)
  expect(screen.getByText(/older ones are not listed/i)).toBeInTheDocument()
})

test("capped list with an empty picker still shows the notice and a lookup link for the entered date and amount", () => {
  render(<TransferForm action={noop} maxAmount={100} importedTruncated />)
  expect(screen.getByLabelText(/imported bank deposit/i)).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: /look up deposits/i })).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText(/transfer date/i), { target: { value: "2024-03-05" } })
  fireEvent.change(screen.getByLabelText(/amount deposited/i), { target: { value: "50.00" } })
  expect(screen.getByRole("link", { name: /look up deposits/i })).toHaveAttribute("href", "?date=2024-03-05&amount=50.00")
})

test("filtered list shows the filter notice with a reset link and hides the truncation notice", () => {
  render(<TransferForm action={noop} maxAmount={100} imported={imported} importedTruncated importedFiltered />)
  expect(screen.getByText(/one date and amount only/i)).toBeInTheDocument()
  expect(screen.getByRole("link", { name: /show newest deposits/i })).toHaveAttribute("href", "?")
  expect(screen.queryByText(/older ones are not listed/i)).not.toBeInTheDocument()
})

test("filtered list with no matches still renders the picker so the reset link is reachable", () => {
  render(<TransferForm action={noop} maxAmount={100} importedFiltered />)
  expect(screen.getByRole("link", { name: /show newest deposits/i })).toBeInTheDocument()
})

test("rerender without the picked deposit drops the pick, unlocks fields and stops submitting its id", () => {
  const { container, rerender } = render(<TransferForm action={noop} maxAmount={100} imported={imported} />)
  fireEvent.change(screen.getByLabelText(/imported bank deposit/i), { target: { value: "7" } })
  const hidden = () => container.querySelector('input[type="hidden"][name="importedTransactionId"]') as HTMLInputElement
  expect(hidden().value).toBe("7")
  rerender(<TransferForm action={noop} maxAmount={100} imported={[]} importedFiltered />)
  expect(hidden().value).toBe("")
  expect(screen.getByLabelText(/amount deposited/i)).not.toHaveAttribute("readonly")
  expect(screen.getByLabelText(/transfer date/i)).not.toHaveAttribute("readonly")
})

test("sends one submission token, stable across submits and rerenders (#491)", async () => {
  const tokens: (string | null)[] = []
  const action = jest.fn(async (_p: unknown, fd: FormData) => {
    tokens.push(fd.get("submissionToken") as string | null)
    return { error: "boom" }
  })
  const { container, rerender } = render(<TransferForm action={action} maxAmount={100} imported={imported} />)
  const form = container.querySelector("form")!
  await act(async () => { fireEvent.submit(form) })
  // A lookup navigation re-renders the page with different props; the form keeps its token.
  rerender(<TransferForm action={action} maxAmount={100} imported={[]} importedFiltered />)
  await act(async () => { fireEvent.submit(form) })
  expect(tokens).toHaveLength(2)
  expect(tokens[0]).toMatch(/^[0-9a-f-]{36}$/)
  expect(tokens[1]).toBe(tokens[0])
})

test("falls back to getRandomValues when crypto.randomUUID is unavailable (insecure context)", async () => {
  const original = globalThis.crypto.randomUUID
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
  try {
    const tokens: (string | null)[] = []
    const action = jest.fn(async (_p: unknown, fd: FormData) => {
      tokens.push(fd.get("submissionToken") as string | null)
      return { error: "boom" }
    })
    const { container } = render(<TransferForm action={action} maxAmount={100} imported={imported} />)
    const form = container.querySelector("form")!
    await act(async () => { fireEvent.submit(form) })
    await act(async () => { fireEvent.submit(form) })
    expect(tokens[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(tokens[1]).toBe(tokens[0])
  } finally {
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: original, configurable: true })
  }
})

describe("admin window-guard override", () => {
  const windowErr = async () => ({ error: "An imported deposit for this amount on 2026-07-28 (within 7 days of this transfer) already booked" })

  async function submit(props: { isAdmin?: boolean; action?: (p: unknown, f: FormData) => Promise<{ error: string } | undefined> }) {
    render(<TransferForm action={props.action ?? windowErr} maxAmount={100} isAdmin={props.isAdmin} />)
    fireEvent.change(screen.getByLabelText(/amount deposited/i), { target: { value: "50.00" } })
    fireEvent.change(screen.getByLabelText(/deposited by/i), { target: { value: "T" } })
    await act(async () => { fireEvent.submit(screen.getByRole("button", { name: /record transfer/i }).closest("form")!) })
  }

  test("admin sees the checkbox after a window error", async () => {
    await submit({ isAdmin: true })
    expect(screen.getByLabelText(/admin: record anyway/i)).toBeInTheDocument()
  })

  test("non-admin sees only the message", async () => {
    await submit({ isAdmin: false })
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.queryByLabelText(/admin: record anyway/i)).not.toBeInTheDocument()
  })

  test("admin does not see it for other errors", async () => {
    await submit({ isAdmin: true, action: async () => ({ error: "Something else" }) })
    expect(screen.queryByLabelText(/admin: record anyway/i)).not.toBeInTheDocument()
  })
})

test("edit mode prefills date/amount/notes and shows only the correctable fields", () => {
  render(
    <TransferForm
      action={noop}
      maxAmount={2000}
      imported={imported}
      transfer={{ date: "2026-07-31", amount: "1500.00", notes: "slip 12" }}
    />,
  )
  expect((screen.getByLabelText(/transfer date/i) as HTMLInputElement).value).toBe("2026-07-31")
  expect((screen.getByLabelText(/amount deposited/i) as HTMLInputElement).value).toBe("1500.00")
  expect((screen.getByLabelText(/notes/i) as HTMLTextAreaElement).value).toBe("slip 12")
  expect(screen.queryByLabelText(/imported bank deposit/i)).not.toBeInTheDocument()
  expect(screen.queryByLabelText(/deposited by/i)).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument()
})

describe("edit mode safeguards", () => {
  const transfer = { date: "2026-07-31", amount: "40.00", notes: "kept" }

  test("sends loaded amount and date for the stale-form check and keeps edited notes across a reset", () => {
    const { container } = render(<TransferForm action={noop} maxAmount={100} transfer={transfer} />)
    expect((container.querySelector('input[name="expectedAmount"]') as HTMLInputElement).value).toBe("40.00")
    expect((container.querySelector('input[name="expectedDate"]') as HTMLInputElement).value).toBe("2026-07-31")
    const notes = screen.getByLabelText(/notes/i) as HTMLTextAreaElement
    fireEvent.change(notes, { target: { value: "edited" } })
    container.querySelector("form")!.reset()
    expect(notes.value).toBe("edited")
  })

  test("the window-guard override is dropped when amount changes after confirming", async () => {
    const action = async () => ({ error: "dup (within 7 days of this transfer) already booked" })
    const { container } = render(<TransferForm action={action} maxAmount={100} transfer={transfer} isAdmin />)
    await act(async () => { fireEvent.submit(container.querySelector("form")!) })
    fireEvent.click(screen.getByRole("checkbox"))
    const flag = () => (container.querySelector('input[name="overrideWindowGuard"]') as HTMLInputElement).value
    expect(flag()).toBe("true")
    fireEvent.change(screen.getByLabelText(/amount deposited/i), { target: { value: "41.00" } })
    expect(flag()).toBe("")
    expect(screen.getByRole("checkbox")).not.toBeChecked()
  })
})

test("offers 'Record anyway' only after a negative-float warning, and does not cap the amount (#934)", async () => {
  const warn = async () => ({ error: "Transfer amount exceeds balance of 100.00 and would make the float negative.", negativeBalanceWarning: true })
  const { container } = render(<TransferForm action={warn} maxAmount={100} />)
  expect(screen.queryByRole("button", { name: /record anyway/i })).not.toBeInTheDocument()
  expect(container.querySelector("input[name=amount]")).not.toHaveAttribute("max")
  await act(async () => { fireEvent.submit(container.querySelector("form")!) })
  const btn = await screen.findByRole("button", { name: /record anyway/i })
  expect(btn).toHaveAttribute("name", "confirmNegative")
  expect(btn).toHaveAttribute("value", "true")
})
