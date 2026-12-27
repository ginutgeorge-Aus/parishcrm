/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { render, screen, within, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BankReviewTable } from "@/components/accounting/BankReviewTable"
import type { ReviewRow, Account, Family } from "@/components/accounting/BankReviewTable"

// Render the shadcn Select as a plain native <select> — this test drives
// BankReviewTable's row/category state machine, not Radix internals, and the
// existing assertions query <option> elements directly (matches the pattern
// already used in petty-cash-ImportClient.test.tsx).
jest.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, disabled, children }: any) => (
    <select
      value={value ?? ""}
      disabled={disabled}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: any) => <>{children}</>,
  SelectValue: ({ placeholder }: any) => (placeholder ? <option value="">{placeholder}</option> : null),
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectGroup: ({ children }: any) => <>{children}</>,
  SelectLabel: () => null,
  SelectItem: ({ value, children }: any) => <option value={value}>{children}</option>,
}))

const accounts: Account[] = [
  { id: 1, code: "4001", name: "Tithes", type: "INCOME" },
  { id: 2, code: "5001", name: "Maintenance", type: "EXPENSE" },
]

const families: Family[] = [
  {
    id: 1,
    name: "Smith",
    people: [{ id: 10, firstName: "John", lastName: "Smith", bankingName: null }],
  },
  {
    id: 2,
    name: "Jones",
    people: [{ id: 20, firstName: "Mary", lastName: "Jones", bankingName: "M J PAYMENTS" }],
  },
]

function makeRow(overrides: Partial<ReviewRow> = {}): ReviewRow {
  return {
    date: "2026-05-01",
    description: "PAYMENT FROM JOHN SMITH",
    details: "PAYMENT FROM JOHN SMITH | 123456789 | REF TITHE",
    amount: "500.00",
    type: "INCOME",
    bankRef: "ANZ_12345_20260501_500.00_PAYMENTFROMJOHN_5000000",
    dedupKey: "12345_20260501_500.00_PAYMENTFROMJOHN",
    accountId: 1,
    skip: false,
    isDuplicate: false,
    familyId: 1,
    personId: 10,
    fromPettyCash: false,
    ...overrides,
  }
}

const baseProps = {
  rows: [makeRow()],
  period: { from: "2026-05-01", to: "2026-05-31" },
  parseErrors: [],
  accounts,
  families,
  importError: null,
  importing: false,
  onUpdateRow: jest.fn(),
  onSetAllCategory: jest.fn(),
  onToggleSkipAll: jest.fn(),
  onConfirm: jest.fn(),
  onBack: jest.fn(),
}

describe("BankReviewTable description cell", () => {
  it("renders primary description text", () => {
    render(<BankReviewTable {...baseProps} />)
    const table = screen.getByRole("table")
    expect(within(table).getByText("PAYMENT FROM JOHN SMITH")).toBeInTheDocument()
  })

  it("renders extra details lines when details has more than one segment", () => {
    render(<BankReviewTable {...baseProps} />)
    const table = screen.getByRole("table")
    expect(within(table).getByText("123456789 | REF TITHE")).toBeInTheDocument()
  })

  it("does not render extra line when description and details are identical", () => {
    const row = makeRow({
      description: "PAYMENT FROM JOHN SMITH",
      details: "PAYMENT FROM JOHN SMITH",
    })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    const cell = within(table).getByText("PAYMENT FROM JOHN SMITH").closest("td")
    expect(cell?.querySelectorAll(".text-muted-foreground")).toHaveLength(0)
  })

  it("does not render extra line when details is empty", () => {
    const row = makeRow({ description: "TRANSFER", details: "" })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    expect(within(table).getByText("TRANSFER")).toBeInTheDocument()
    const cell = within(table).getByText("TRANSFER").closest("td")
    expect(cell?.querySelectorAll(".text-muted-foreground")).toHaveLength(0)
  })
})

describe("BankReviewTable amount cell", () => {
  it("uses the house .tabular utility, not font-mono", () => {
    render(<BankReviewTable {...baseProps} />)
    const table = screen.getByRole("table")
    const cell = within(table).getByText("PAYMENT FROM JOHN SMITH").closest("tr")!.querySelector("td:nth-child(3)")
    expect(cell?.className).toMatch(/\btabular\b/)
    expect(cell?.className).not.toMatch(/font-mono/)
  })
})

describe("BankReviewTable category select — filtered by row type", () => {
  it("INCOME row offers only income accounts", () => {
    render(<BankReviewTable {...baseProps} rows={[makeRow({ type: "INCOME" })]} />)
    const table = screen.getByRole("table")
    const tr = within(table).getByText("PAYMENT FROM JOHN SMITH").closest("tr")!
    expect(within(tr).getByRole("option", { name: "4001 — Tithes" })).toBeInTheDocument()
    expect(within(tr).queryByRole("option", { name: "5001 — Maintenance" })).not.toBeInTheDocument()
  })

  it("EXPENSE row offers only expense accounts", () => {
    render(<BankReviewTable {...baseProps} rows={[makeRow({ type: "EXPENSE", accountId: null })]} />)
    const table = screen.getByRole("table")
    const tr = within(table).getByText("PAYMENT FROM JOHN SMITH").closest("tr")!
    expect(within(tr).getByRole("option", { name: "5001 — Maintenance" })).toBeInTheDocument()
    expect(within(tr).queryByRole("option", { name: "4001 — Tithes" })).not.toBeInTheDocument()
  })

  it("Set all dropdown still offers both types", () => {
    render(<BankReviewTable {...baseProps} />)
    const setAll = screen.getByText("— category —").closest("select")!
    expect(within(setAll).getByRole("option", { name: "4001 — Tithes" })).toBeInTheDocument()
    expect(within(setAll).getByRole("option", { name: "5001 — Maintenance" })).toBeInTheDocument()
  })
})

describe("BankReviewTable member combobox", () => {
  it("shows the selected member with family in the trigger", () => {
    render(<BankReviewTable {...baseProps} />)
    const table = screen.getByRole("table")
    const trigger = within(table).getByRole("combobox", { name: "Member" })
    expect(trigger).toHaveTextContent("John Smith (Smith)")
  })

  it("shows — none — when no member selected", () => {
    render(<BankReviewTable {...baseProps} rows={[makeRow({ personId: null, familyId: null })]} />)
    const table = screen.getByRole("table")
    expect(within(table).getByRole("combobox", { name: "Member" })).toHaveTextContent("— none —")
  })

  it("filters by bankingName and selects with derived familyId", async () => {
    const user = userEvent.setup()
    const onUpdateRow = jest.fn()
    render(<BankReviewTable {...baseProps} onUpdateRow={onUpdateRow} />)

    const table = screen.getByRole("table")
    await user.click(within(table).getByRole("combobox", { name: "Member" }))
    await user.type(screen.getByPlaceholderText("Type a name…"), "M J PAY")

    const listbox = screen.getByRole("listbox")
    expect(within(listbox).getByText("Mary Jones (Jones)")).toBeInTheDocument()
    expect(within(listbox).queryByText("John Smith (Smith)")).not.toBeInTheDocument()

    await user.click(within(listbox).getByText("Mary Jones (Jones)"))
    expect(onUpdateRow).toHaveBeenCalledWith(0, { personId: 20, familyId: 2 })
  })

  it("filters by first/last name", async () => {
    const user = userEvent.setup()
    render(<BankReviewTable {...baseProps} />)

    const table = screen.getByRole("table")
    await user.click(within(table).getByRole("combobox", { name: "Member" }))
    await user.type(screen.getByPlaceholderText("Type a name…"), "Mary")

    const listbox = screen.getByRole("listbox")
    expect(within(listbox).getByText("Mary Jones (Jones)")).toBeInTheDocument()
    expect(within(listbox).queryByText("John Smith (Smith)")).not.toBeInTheDocument()
  })

  it("clears both personId and familyId via — none —", async () => {
    const user = userEvent.setup()
    const onUpdateRow = jest.fn()
    render(<BankReviewTable {...baseProps} onUpdateRow={onUpdateRow} />)

    const table = screen.getByRole("table")
    await user.click(within(table).getByRole("combobox", { name: "Member" }))
    await user.click(within(screen.getByRole("listbox")).getByText("— none —"))

    expect(onUpdateRow).toHaveBeenCalledWith(0, { personId: null, familyId: null })
  })

  it("is disabled when the row is skipped", () => {
    render(<BankReviewTable {...baseProps} rows={[makeRow({ skip: true })]} />)
    const table = screen.getByRole("table")
    expect(within(table).getByRole("combobox", { name: "Member" })).toBeDisabled()
  })
})

describe("BankReviewTable split", () => {
  it("seeds a single full-amount line when Split is clicked", async () => {
    const user = userEvent.setup()
    const onUpdateRow = jest.fn()
    render(<BankReviewTable {...baseProps} onUpdateRow={onUpdateRow} />)
    const table = screen.getByRole("table")
    await user.click(within(table).getByRole("button", { name: "Split…" }))
    expect(onUpdateRow).toHaveBeenCalledWith(0, {
      // `_key` is a client-only stable React key — assert the payload
      // fields without pinning the generated key value.
      splits: [
        expect.objectContaining({ accountId: 1, familyId: 1, personId: 10, amount: "500.00" }),
      ],
    })
  })

  it("disables import while split allocations do not sum to the row total", () => {
    const row = makeRow({
      splits: [
        { accountId: 1, amount: "300.00", familyId: null, personId: null },
        { accountId: 1, amount: "100.00", familyId: null, personId: null },
      ],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    expect(within(table).getByText(/unallocated/)).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^Import/ })[0]).toBeDisabled()
  })

  it("enables import once split allocations sum to the row total", () => {
    const row = makeRow({
      splits: [
        { accountId: 1, amount: "300.00", familyId: null, personId: null },
        { accountId: 1, amount: "200.00", familyId: null, personId: null },
      ],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    expect(within(table).getByText("fully allocated")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^Import/ })[0]).not.toBeDisabled()
  })

  it("never shows NaN when a split amount is a lone '.' (half-typed or saved draft)", () => {
    const row = makeRow({
      splits: [
        { accountId: 1, amount: ".", familyId: null, personId: null },
        { accountId: 1, amount: "200.00", familyId: null, personId: null },
      ],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    expect(within(table).queryByText(/NaN/)).not.toBeInTheDocument()
    expect(within(table).getByText("Enter a valid amount for every split")).toBeInTheDocument()
  })

  it("never says fully allocated while a split amount is invalid (500.00 + '.')", () => {
    const row = makeRow({
      splits: [
        { accountId: 1, amount: "500.00", familyId: null, personId: null },
        { accountId: 1, amount: ".", familyId: null, personId: null },
      ],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} />)
    const table = screen.getByRole("table")
    expect(within(table).queryByText("fully allocated")).not.toBeInTheDocument()
    expect(within(table).queryByText(/NaN/)).not.toBeInTheDocument()
    expect(within(table).getByText("Enter a valid amount for every split")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^Import/ })[0]).toBeDisabled()
  })

  it("accepts '.' then '.5' typed one key at a time into a split amount", async () => {
    const user = userEvent.setup()
    const onUpdateRow = jest.fn()
    const row = makeRow({
      splits: [{ accountId: 1, amount: "", familyId: null, personId: null }],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} onUpdateRow={onUpdateRow} />)
    const table = screen.getByRole("table")
    const input = within(table).getAllByRole("textbox").find((el) => (el as HTMLInputElement).value === "")!
    await user.type(input, ".")
    expect(onUpdateRow.mock.calls.at(-1)![1].splits[0].amount).toBe(".")
  })

  // newly added lines carry a stable client `_key` so a line's row (and
  // its member-combobox popover) tracks the data, not the array index, when an
  // earlier line is removed.
  it("assigns a stable client key to newly added split lines", async () => {
    const user = userEvent.setup()
    const onUpdateRow = jest.fn()
    const row = makeRow({
      splits: [{ accountId: 1, amount: "300.00", familyId: null, personId: null }],
    })
    render(<BankReviewTable {...baseProps} rows={[row]} onUpdateRow={onUpdateRow} />)
    const table = screen.getByRole("table")
    await user.click(within(table).getByRole("button", { name: "+ Add line" }))
    const appended = onUpdateRow.mock.calls.at(-1)![1].splits.at(-1)
    expect(typeof appended._key).toBe("string")
    expect(appended._key.length).toBeGreaterThan(0)
  })
})

describe("BankReviewTable — summary + filters", () => {
  const renderTable = (rows: ReviewRow[]) => render(<BankReviewTable {...baseProps} rows={rows} />)

  it("shows stat tiles", () => {
    renderTable([
      makeRow({ bankRef: "a", accountId: null, personId: null }),
      makeRow({ bankRef: "b", accountId: 1 }),
    ])
    expect(screen.getByText("Need category").nextSibling).toHaveTextContent("1")
  })

  it("filters rows by tab without changing them", () => {
    renderTable([
      makeRow({ bankRef: "a", accountId: null, description: "NEEDS ONE", details: "NEEDS ONE" }),
      makeRow({ bankRef: "b", accountId: 1, description: "DONE ONE", details: "DONE ONE" }),
    ])
    fireEvent.click(screen.getByRole("button", { name: /Needs category/ }))
    expect(screen.getAllByText("NEEDS ONE").length).toBeGreaterThan(0)
    expect(screen.queryByText("DONE ONE")).not.toBeInTheDocument()
  })

  it("chips possible duplicates", () => {
    renderTable([makeRow({ bankRef: "a", isPossibleDuplicate: true, skip: true })])
    expect(screen.getAllByText("POSSIBLE DUPLICATE").length).toBeGreaterThan(0)
  })

  it("tells the user how many rows still need a category", () => {
    renderTable([makeRow({ bankRef: "a", accountId: null }), makeRow({ bankRef: "b", accountId: null })])
    expect(screen.getByText("2 rows still need a category")).toBeInTheDocument()
  })
})

describe("BankReviewTable filtering", () => {
  const uncategorised = makeRow({ bankRef: "A", description: "ALPHA", accountId: null })
  const categorised = makeRow({ bankRef: "B", description: "BRAVO", accountId: 1 })

  function Harness({ initial }: { initial: ReviewRow[] }) {
    const [rows, setRows] = useState(initial)
    return (
      <BankReviewTable
        {...baseProps}
        rows={rows}
        onUpdateRow={(i, patch) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)))}
      />
    )
  }

  it("bulk actions pass only the indices visible in the active filter", () => {
    const onToggleSkipAll = jest.fn()
    const onSetAllCategory = jest.fn()
    render(<BankReviewTable {...baseProps} rows={[uncategorised, categorised]} onToggleSkipAll={onToggleSkipAll} onSetAllCategory={onSetAllCategory} />)
    fireEvent.click(screen.getByRole("button", { name: /Needs category/ }))
    fireEvent.click(screen.getByRole("button", { name: "Skip all" }))
    expect(onToggleSkipAll).toHaveBeenCalledWith(true, [0])
    fireEvent.click(screen.getByRole("button", { name: "Include all" }))
    expect(onToggleSkipAll).toHaveBeenCalledWith(false, [0])
    fireEvent.change(document.getElementById("bank-set-all")?.closest("select") ?? screen.getAllByRole("combobox")[0], { target: { value: "1" } })
    expect(onSetAllCategory).toHaveBeenCalledWith(1, [0])
  })

  it("keeps a just-edited row visible on the Needs category tab until the filter changes", () => {
    render(<Harness initial={[uncategorised, categorised]} />)
    fireEvent.click(screen.getByRole("button", { name: /Needs category/ }))
    const table = screen.getByRole("table")
    expect(within(table).queryByText("BRAVO")).not.toBeInTheDocument()
    const tr = within(table).getByText("ALPHA").closest("tr")!
    fireEvent.change(tr.querySelector("select")!, { target: { value: "1" } })
    expect(within(screen.getByRole("table")).getByText("ALPHA")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Matched member/ }))
    fireEvent.click(screen.getByRole("button", { name: /Needs category/ }))
    expect(within(screen.getByRole("table")).queryByText("ALPHA")).not.toBeInTheDocument()
  })

  it("shows an empty-state message in table and card views when a filter matches nothing", () => {
    render(<BankReviewTable {...baseProps} rows={[categorised]} />)
    fireEvent.click(screen.getByRole("button", { name: /Needs category/ }))
    expect(screen.getAllByText("No rows match this filter")).toHaveLength(2)
  })

  it("shows the import error beside the footer Import button too", () => {
    render(<BankReviewTable {...baseProps} importError="Boom" />)
    expect(screen.getAllByText("Boom")).toHaveLength(2)
  })

  it("blocks import while a row needs a category", () => {
    render(<BankReviewTable {...baseProps} rows={[uncategorised]} />)
    for (const b of screen.getAllByRole("button", { name: /Import 1 transaction/ })) expect(b).toBeDisabled()
  })
})
