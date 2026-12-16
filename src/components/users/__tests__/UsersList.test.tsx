import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { UsersList, type UserRow } from "../UsersList"

const rows: UserRow[] = [
  { id: 1, name: "Alice Admin", email: "alice@x.org", role: "ADMIN", isLocked: false, lastLogin: "1 Dec 2026", actions: <button>act-1</button> },
  { id: 2, name: "Bob Pastor", email: "bob@x.org", role: "PASTOR", isLocked: true, lastLogin: "Never", actions: null },
  { id: 3, name: "Cara Viewer", email: "cara@y.org", role: "VIEWER", isLocked: false, lastLogin: "Never", actions: null },
]

describe("UsersList", () => {
  it("shows all users and a plain count by default", () => {
    render(<UsersList rows={rows} />)
    expect(screen.getByRole("status")).toHaveTextContent("3 users")
    expect(screen.getAllByText("Alice Admin").length).toBeGreaterThan(0)
  })

  it("filters by name or email search and shows n of N", async () => {
    render(<UsersList rows={rows} />)
    await userEvent.type(screen.getByRole("searchbox", { name: /search users/i }), "y.org")
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3 users")
    expect(screen.queryByText("Alice Admin")).toBeNull()
  })

  it("also matches the name in search", async () => {
    render(<UsersList rows={rows} />)
    await userEvent.type(screen.getByRole("searchbox", { name: /search users/i }), "bob pas")
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3 users")
    expect(screen.getAllByText("Bob Pastor").length).toBeGreaterThan(0)
  })

  it("filters by role", async () => {
    render(<UsersList rows={rows} />)
    await userEvent.selectOptions(screen.getByLabelText(/role/i), "PASTOR")
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3 users")
  })

  it("marks locked users with a Locked pill and unlocked with Active", () => {
    render(<UsersList rows={rows} />)
    const table = screen.getByRole("table", { name: "Users" })
    expect(within(table).getAllByText("Locked")).toHaveLength(1)
    expect(within(table).getAllByText("Active")).toHaveLength(2)
  })

  it("shows Active and Locked pills on mobile cards too", () => {
    render(<UsersList rows={rows} />)
    const cards = screen.getByRole("list")
    expect(within(cards).getAllByText("Locked")).toHaveLength(1)
    expect(within(cards).getAllByText("Active")).toHaveLength(2)
  })

  it("shows an empty message when nothing matches", async () => {
    render(<UsersList rows={rows} />)
    await userEvent.type(screen.getByRole("searchbox", { name: /search users/i }), "zzz")
    expect(screen.getAllByText("No users found").length).toBeGreaterThan(0)
  })

  it("renders pre-built row actions", () => {
    render(<UsersList rows={rows} />)
    expect(screen.getAllByText("act-1").length).toBeGreaterThan(0)
  })

  it("falls back to all roles when the selected role disappears from the rows", async () => {
    const { rerender } = render(<UsersList rows={rows} />)
    await userEvent.selectOptions(screen.getByLabelText(/role/i), "PASTOR")
    rerender(<UsersList rows={rows.filter((r) => r.role !== "PASTOR")} />)
    expect(screen.getByRole("status")).toHaveTextContent("2 users")
  })

  it("does not re-apply a cleared role filter when that role reappears", async () => {
    const { rerender } = render(<UsersList rows={rows} />)
    await userEvent.selectOptions(screen.getByLabelText(/role/i), "PASTOR")
    rerender(<UsersList rows={rows.filter((r) => r.role !== "PASTOR")} />)
    rerender(<UsersList rows={rows} />)
    expect(screen.getByRole("status")).toHaveTextContent("3 users")
    expect(screen.getByLabelText(/role/i)).toHaveValue("")
  })
})
