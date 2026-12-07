import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("@/lib/actions/group", () => ({
  addGroupMember: jest.fn(),
  removeGroupMember: jest.fn(),
  searchGroupCandidates: jest.fn(),
  updateGroupMember: jest.fn(),
}))

jest.mock("@/lib/actions/groupAddRequest", () => ({ requestGroupMember: jest.fn() }))

import { removeGroupMember } from "@/lib/actions/group"
import { MembersPanel } from "@/components/groups/MembersPanel"

const remove = removeGroupMember as jest.Mock
const members = [{ personId: 5, name: "Sam Example", role: "MEMBER", title: "" }]

beforeEach(() => { jest.clearAllMocks(); remove.mockResolvedValue(undefined) })

describe("MembersPanel remove", () => {
  it("asks for confirmation before removing a member", async () => {
    render(<MembersPanel groupId={2} members={members as any} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove" }))
    expect(remove).not.toHaveBeenCalled()
    expect(await screen.findByText("Remove Sam Example from this group?")).toBeInTheDocument()
    const confirm = screen.getAllByRole("button", { name: "Remove" }).at(-1)!
    fireEvent.click(confirm)
    await waitFor(() => expect(remove).toHaveBeenCalledWith(2, 5))
  })
})

describe("MembersPanel request mode", () => {
  it("leader sees 'Request add' and files a request, never a direct add", async () => {
    const { searchGroupCandidates, addGroupMember } = jest.requireMock("@/lib/actions/group")
    const { requestGroupMember } = jest.requireMock("@/lib/actions/groupAddRequest")
    searchGroupCandidates.mockResolvedValue({ people: [{ id: 8, name: "Ann Lee", familyName: "Lee" }] })
    requestGroupMember.mockResolvedValue({ success: "Request sent for approval" })
    render(<MembersPanel groupId={2} members={[]} requestMode />)
    fireEvent.change(screen.getByLabelText("Search people to add"), { target: { value: "ann" } })
    fireEvent.click(screen.getByRole("button", { name: "Search" }))
    fireEvent.click(await screen.findByRole("button", { name: "Request add" }))
    await waitFor(() => expect(requestGroupMember).toHaveBeenCalledWith(2, 8))
    expect(addGroupMember).not.toHaveBeenCalled()
    expect(await screen.findByText("Request sent. Staff will review it.")).toBeTruthy()
  })
})
