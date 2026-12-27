import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import { MergeClient } from "@/components/families/MergeClient"
import { previewMerge, mergeFamilies } from "@/lib/actions/family"

jest.mock("@/lib/actions/family", () => ({
  previewMerge: jest.fn(),
  mergeFamilies: jest.fn(),
}))

// Render the searchable FamilyPicker as a plain native <select> — this test
// drives MergeClient's source/target selection logic, not the popover (the
// picker has its own suite). The `id` is kept so getByLabelText resolves it
// via the existing <Label htmlFor>.
jest.mock("@/components/families/FamilyPicker", () => ({
  FamilyPicker: ({ id, families, value, onChange, disabledIds = [], disabled }: any) => (
    <select id={id} disabled={disabled} value={value ?? ""} onChange={(e: any) => e.target.value && onChange(Number(e.target.value))}>
      <option value="">Select family…</option>
      {families.map((f: any) => (
        <option key={f.id} value={f.id} disabled={disabledIds.includes(f.id)}>{f.name}</option>
      ))}
    </select>
  ),
}))

const mockPush = jest.fn()
const mockRefresh = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}))

const mockPreview = previewMerge as jest.Mock
const mockMerge = mergeFamilies as jest.Mock

const families = [
  { id: 1, name: "Smith Family", memberNo: "M001" },
  { id: 2, name: "Jones Family", memberNo: null },
  { id: 3, name: "Brown Family", memberNo: "M003" },
]

function selectSource(value: string) {
  fireEvent.change(screen.getByLabelText(/family to remove/i), { target: { value } })
}

function selectTarget(value: string) {
  fireEvent.change(screen.getByLabelText(/family to keep/i), { target: { value } })
}

describe("MergeClient", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe("selection screen", () => {
    it("renders family options in both dropdowns", () => {
      render(<MergeClient families={families} />)
      const sourceOptions = screen.getAllByRole("option", { name: /smith family/i })
      expect(sourceOptions.length).toBeGreaterThanOrEqual(1)
    })

    it("shows warning and disables Preview button when same family selected for source and target", () => {
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("1")
      expect(screen.getByText(/must be different/i)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: /preview merge/i })).toBeDisabled()
    })

    it("disables the family chosen on the other side and can swap direction", () => {
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      const source = screen.getByLabelText(/family to remove/i)
      const target = screen.getByLabelText(/family to keep/i)
      expect(within(source).getByRole("option", { name: "Jones Family" })).toBeDisabled()
      expect(within(target).getByRole("option", { name: "Smith Family" })).toBeDisabled()
      fireEvent.click(screen.getByRole("button", { name: /swap families/i }))
      expect(source).toHaveValue("2")
      expect(target).toHaveValue("1")
    })

    it("disables Preview button when source is empty", () => {
      render(<MergeClient families={families} />)
      selectTarget("2")
      expect(screen.getByRole("button", { name: /preview merge/i })).toBeDisabled()
    })

    it("disables Preview button when target is empty", () => {
      render(<MergeClient families={families} />)
      selectSource("1")
      expect(screen.getByRole("button", { name: /preview merge/i })).toBeDisabled()
    })

    it("does not show same-family warning when different families selected", () => {
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      expect(screen.queryByText(/must be different/i)).not.toBeInTheDocument()
    })
  })

  describe("preview", () => {
    const successPreview = {
      source: { id: 1, name: "Smith Family" },
      target: { id: 2, name: "Jones Family" },
      peopleCount: 3,
      transactionCount: 7,
      fundraiserEntryCount: 0,
      fundraiserEntriesKeptSeparate: 0,
      conflicts: [], droppedFields: [], duplicateHeads: [],
    }

    it("offers to demote the source's head and passes the choice to the merge", async () => {
      mockPreview.mockResolvedValue({ ...successPreview, duplicateHeads: ["Ann Smith"] })
      mockMerge.mockResolvedValue(null)
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      expect(await screen.findByText(/two heads/i)).toBeInTheDocument()
      fireEvent.click(screen.getByRole("checkbox"))
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      await waitFor(() => expect(mockMerge).toHaveBeenCalledWith(1, 2, true))
    })

    it("renders people and transaction counts after successful preview", async () => {
      mockPreview.mockResolvedValue(successPreview)
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))

      await waitFor(() => expect(screen.getByText(/confirm merge/i)).toBeInTheDocument())
      expect(screen.getByText(/3 people will be reassigned/i)).toBeInTheDocument()
      expect(screen.getByText(/7 transactions will be reassigned/i)).toBeInTheDocument()
      expect(screen.queryByText(/fundraiser entries will be reassigned/i)).not.toBeInTheDocument()
    })

    it("lists source details that will be lost (AUD-5-03)", async () => {
      mockPreview.mockResolvedValue({ ...successPreview, droppedFields: ["Address", "Member number"] })
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      await waitFor(() => expect(screen.getByText("Member number")).toBeInTheDocument())
      expect(screen.getByText("Address")).toBeInTheDocument()
    })

    it("shows the fundraiser entry count when the source has entries", async () => {
      mockPreview.mockResolvedValue({ ...successPreview, fundraiserEntryCount: 2 })
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      await waitFor(() => expect(screen.getByText(/2 fundraiser entries will be reassigned/i)).toBeInTheDocument())
      expect(screen.queryByText(/can't be combined/i)).not.toBeInTheDocument()
    })

    it("warns in the preview when some fundraiser entries will stay separate", async () => {
      mockPreview.mockResolvedValue({ ...successPreview, fundraiserEntryCount: 2, fundraiserEntriesKeptSeparate: 1 })
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      expect(await screen.findByText(/1 of them can't be combined/i)).toBeInTheDocument()
    })

    it("shows conflict names and disables Confirm button when conflicts present", async () => {
      mockPreview.mockResolvedValue({
        ...successPreview,
        conflicts: ["Alice Smith", "Bob Smith"], droppedFields: [],
      })
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))

      // Wait for the button itself to settle, not just the conflict text. Preview
      // and Confirm share one useTransition, so `isPending` can still be true when
      // the conflict block first renders — the button then reads "Merging…", and a
      // role query for /confirm merge/i races and misses under CI CPU contention
      //. findByRole waits until the label flips back to "Confirm merge".
      await screen.findByRole("button", { name: /confirm merge/i })
      expect(screen.getByText(/cannot merge/i)).toBeInTheDocument()
      expect(screen.getByText("Alice Smith")).toBeInTheDocument()
      expect(screen.getByText("Bob Smith")).toBeInTheDocument()
      expect(screen.getByRole("button", { name: /confirm merge/i })).toBeDisabled()
    })

    it("locks both pickers and Swap while a preview is loading", async () => {
      let resolve!: (v: unknown) => void
      mockPreview.mockReturnValue(new Promise((r) => { resolve = r }))
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      await waitFor(() => expect(screen.getByRole("button", { name: /swap families/i })).toBeDisabled())
      expect(screen.getByLabelText(/family to remove/i)).toBeDisabled()
      expect(screen.getByLabelText(/family to keep/i)).toBeDisabled()
      resolve({ error: "x" })
      await waitFor(() => expect(screen.getByRole("button", { name: /swap families/i })).toBeEnabled())
    })

    it("shows error message when previewMerge returns an error", async () => {
      mockPreview.mockResolvedValue({ error: "Families not found" })
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))

      await waitFor(() => expect(screen.getByText("Families not found")).toBeInTheDocument())
      // stays on selection screen (no confirm heading)
      expect(screen.queryByText(/confirm merge/i)).not.toBeInTheDocument()
    })
  })

  describe("confirm / merge", () => {
    const successPreview = {
      source: { id: 1, name: "Smith Family" },
      target: { id: 2, name: "Jones Family" },
      peopleCount: 2,
      transactionCount: 4,
      conflicts: [], droppedFields: [], duplicateHeads: [],
    }

    async function reachConfirmScreen() {
      mockPreview.mockResolvedValue(successPreview)
      render(<MergeClient families={families} />)
      selectSource("1")
      selectTarget("2")
      fireEvent.click(screen.getByRole("button", { name: /preview merge/i }))
      // Wait for the exact element the callers then click — not just the heading
      // text. getByText could resolve a render before the button is queryable by
      // role, so a synchronous getByRole afterwards races under CPU contention
      // on the 2-core CI runner.
      await screen.findByRole("button", { name: /confirm merge/i })
    }

    it("navigates to /families on successful merge", async () => {
      await reachConfirmScreen()
      mockMerge.mockResolvedValue(null)
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/families"))
    })

    it("shows the kept-separate fundraiser rows after the merge instead of navigating away", async () => {
      await reachConfirmScreen()
      mockMerge.mockResolvedValue({ success: true, fundraiser: { moved: 0, folded: 0, unlinked: 2 } })
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      expect(await screen.findByText(/2 fundraiser entries were kept as separate rows/i)).toBeInTheDocument()
      expect(mockPush).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole("button", { name: /back to families/i }))
      expect(mockPush).toHaveBeenCalledWith("/families")
    })

    it("navigates straight away when every fundraiser entry was moved or combined", async () => {
      await reachConfirmScreen()
      mockMerge.mockResolvedValue({ success: true, fundraiser: { moved: 1, folded: 1, unlinked: 0 } })
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/families"))
    })

    it("shows error and does not navigate when mergeFamilies returns an error", async () => {
      await reachConfirmScreen()
      mockMerge.mockResolvedValue({ error: "Merge failed" })
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      await waitFor(() => expect(screen.getByText("Merge failed")).toBeInTheDocument())
      expect(mockPush).not.toHaveBeenCalled()
    })

    it("shows conflict error and does not navigate when merge returns conflicts", async () => {
      await reachConfirmScreen()
      mockMerge.mockResolvedValue({ conflicts: ["Alice Smith"] })
      fireEvent.click(screen.getByRole("button", { name: /confirm merge/i }))
      await waitFor(() => expect(screen.getByText(/conflicts/i)).toBeInTheDocument())
      expect(mockPush).not.toHaveBeenCalled()
    })

    it("Cancel button returns to selection screen", async () => {
      await reachConfirmScreen()
      fireEvent.click(screen.getByRole("button", { name: /cancel/i }))
      expect(screen.getByRole("button", { name: /preview merge/i })).toBeInTheDocument()
    })
  })
})
