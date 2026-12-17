/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({
  redirect: jest.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) }),
  notFound: jest.fn(() => { throw new Error("NEXT_NOT_FOUND") }),
  useRouter: () => ({}),
  unstable_rethrow: jest.fn(),
}))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("server-only", () => ({}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    group: { findMany: jest.fn(), findUnique: jest.fn() },
    groupLeaderAccess: { findMany: jest.fn() },
    groupMemberRequest: { findMany: jest.fn() },
  },
}))
jest.mock("@/lib/featureFlags", () => ({ isFeatureOn: jest.fn() }))
jest.mock("@/lib/groupMembers", () => ({ loadMemberRows: jest.fn() }))
jest.mock("@/lib/actions/eventAccess", () => ({ listAssignableOrganisers: jest.fn() }))
jest.mock("@/lib/actions/group", () => ({ createGroup: jest.fn(), updateGroup: jest.fn() }))
jest.mock("@/components/groups/MembersPanel", () => ({
  MembersPanel: ({ members, readOnly }: { members: { name: string }[]; readOnly: boolean }) => (
    <ul data-ro={String(readOnly)}>{members.map((m) => <li key={m.name}>{m.name}</li>)}</ul>
  ),
}))
jest.mock("@/components/groups/LeaderAccessPanel", () => ({
  LeaderAccessPanel: ({ linked }: { linked: { name: string; active: boolean }[] }) => (
    <div>{linked.map((l) => <span key={l.name}>{`${l.name}:${l.active}`}</span>)}</div>
  ),
}))
jest.mock("@/components/groups/ArchiveGroupButton", () => ({
  RestoreGroupButton: () => <button>RestoreStub</button>,
  ArchiveGroupButton: () => <button>ArchiveStub</button>,
}))
jest.mock("@/components/groups/GroupForm", () => ({
  GroupForm: ({ group }: { group?: { name: string } }) => <form>{group ? `edit ${group.name}` : "create form"}</form>,
}))

import GroupsPage from "@/app/(dashboard)/groups/page"
import GroupPage from "@/app/(dashboard)/groups/[id]/page"
import EditGroupPage from "@/app/(dashboard)/groups/[id]/edit/page"
import NewGroupPage from "@/app/(dashboard)/groups/new/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { loadMemberRows } from "@/lib/groupMembers"
import { listAssignableOrganisers } from "@/lib/actions/eventAccess"
import { isFeatureOn } from "@/lib/featureFlags"

const p = prisma as unknown as {
  group: { findMany: jest.Mock; findUnique: jest.Mock }
  groupLeaderAccess: { findMany: jest.Mock }
  groupMemberRequest: { findMany: jest.Mock }
}
const as = (role?: string) => (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "1", role } } : null)
const sp = (o: { category?: string; archived?: string } = {}) => ({ searchParams: Promise.resolve(o) })
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const group = { id: 4, name: "Choir", category: "MINISTRY", description: "Sings", archivedAt: null as Date | null }

beforeEach(() => {
  jest.clearAllMocks()
  ;(isFeatureOn as jest.Mock).mockResolvedValue(true)
  as("ADMIN")
  p.group.findMany.mockResolvedValue([])
  p.group.findUnique.mockResolvedValue(group)
  p.groupLeaderAccess.findMany.mockResolvedValue([
    { user: { id: 7, name: "Liz", email: "l@example.com", role: "EVENT_ORGANISER" } },
    { user: { id: 8, name: "Old", email: "o@example.com", role: "VIEWER" } },
  ])
  p.groupMemberRequest.findMany.mockResolvedValue([])
  ;(loadMemberRows as jest.Mock).mockResolvedValue([{ personId: 3, name: "Jo Doe" }])
  ;(listAssignableOrganisers as jest.Mock).mockResolvedValue([])
})

describe("/groups", () => {
  it("redirects anonymous to login and non-viewers home", async () => {
    as()
    await expect(GroupsPage(sp())).rejects.toThrow("NEXT_REDIRECT /login")
    as("EVENT_ORGANISER")
    await expect(GroupsPage(sp())).rejects.toThrow("NEXT_REDIRECT /")
  })

  it.each(["AUDITOR", "EVENT_ORGANISER"])("redirects %s home without querying", async (role) => {
    as(role)
    await expect(GroupsPage(sp())).rejects.toThrow("NEXT_REDIRECT /")
    expect(p.group.findMany).not.toHaveBeenCalled()
  })

  it("ignores an invalid category filter and keeps All active", async () => {
    const html = renderToStaticMarkup(await GroupsPage(sp({ category: "bogus" })))
    expect(p.group.findMany.mock.calls[0][0].where).toStrictEqual({ archivedAt: null })
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>All<\/a>/)
  })

  it("lists groups with counts, singular/plural, and a New button for managers", async () => {
    p.group.findMany.mockResolvedValue([
      { id: 1, name: "Choir", category: "MINISTRY", description: "Sings", _count: { members: 1 } },
      { id: 2, name: "Board", category: "COMMITTEE", description: "", _count: { members: 3 } },
    ])
    const html = renderToStaticMarkup(await GroupsPage(sp({ category: "COMMITTEE" })))
    expect(p.group.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { archivedAt: null, category: "COMMITTEE" } }))
    expect(html).toContain("1 member<")
    expect(html).toContain("3 members")
    expect(html).toContain("New group")
    expect(html).toContain("Show archived groups")
  })

  it("shows a pending-request badge per group to managers only (#1193)", async () => {
    p.group.findMany.mockResolvedValue([
      { id: 1, name: "Choir", category: "MINISTRY", description: "", _count: { members: 1, memberRequests: 2 } },
      { id: 2, name: "Board", category: "COMMITTEE", description: "", _count: { members: 3, memberRequests: 1 } },
      { id: 3, name: "Quiet", category: "MINISTRY", description: "", _count: { members: 3, memberRequests: 0 } },
    ])
    const html = renderToStaticMarkup(await GroupsPage(sp()))
    expect(p.group.findMany.mock.calls[0][0].select._count.select).toEqual(expect.objectContaining({ memberRequests: true }))
    expect(html).toContain("2 pending requests")
    expect(html).toContain("1 pending request<")
    expect(html.match(/pending request/g)).toHaveLength(2)
  })

  it("does not count or show pending requests for a read-only viewer", async () => {
    as("VIEWER")
    p.group.findMany.mockResolvedValue([{ id: 1, name: "Choir", category: "MINISTRY", description: "", _count: { members: 1 } }])
    const html = renderToStaticMarkup(await GroupsPage(sp()))
    expect(p.group.findMany.mock.calls[0][0].select._count.select).not.toHaveProperty("memberRequests")
    expect(html).not.toContain("pending request")
  })

  it("filtered empty state offers Clear filters and keeps one header New group", async () => {
    const html = renderToStaticMarkup(await GroupsPage(sp({ category: "COMMITTEE" })))
    expect(html).toContain("No groups match these filters")
    expect(html).toMatch(/<a[^>]*href="\/groups"[^>]*>Clear filters<\/a>/)
    expect(html).not.toMatch(/href="[^"]*category=COMMITTEE[^"]*"[^>]*>Clear filters/)
    expect(html.match(/New group/g)).toHaveLength(1)
  })

  it("empty state offers create to managers only; archived view has no New", async () => {
    expect(renderToStaticMarkup(await GroupsPage(sp())).match(/New group/g)).toHaveLength(1)
    as("VIEWER")
    const viewer = renderToStaticMarkup(await GroupsPage(sp()))
    expect(viewer).toContain("No groups yet")
    expect(viewer).not.toContain("New group")
    as("ADMIN")
    const arch = renderToStaticMarkup(await GroupsPage(sp({ archived: "1" })))
    expect(p.group.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { archivedAt: { not: null } } }))
    expect(arch).toContain("Archived groups")
    expect(arch).toContain("No archived groups")
    expect(arch).toContain("Back to active groups")
  })
})

describe("/groups/[id]", () => {
  it("redirects and 404s", async () => {
    as()
    await expect(GroupPage(params("4"))).rejects.toThrow("NEXT_REDIRECT /login")
    as("EVENT_ORGANISER")
    await expect(GroupPage(params("4"))).rejects.toThrow("NEXT_REDIRECT /")
    as("ADMIN")
    await expect(GroupPage(params("abc"))).rejects.toThrow("NEXT_NOT_FOUND")
    p.group.findUnique.mockResolvedValue(null)
    await expect(GroupPage(params("4"))).rejects.toThrow("NEXT_NOT_FOUND")
  })

  it("lists pending add requests with count, names, requester fallback and archived-person label", async () => {
    p.groupMemberRequest.findMany.mockResolvedValue([
      { id: 11, person: { firstName: "Ann", lastName: "Lee", archivedAt: null, family: { name: "Lee" } }, requestedBy: { name: "Liz" } },
      { id: 12, person: { firstName: "Bob", lastName: "Roe", archivedAt: new Date("2026-01-01"), family: { name: "Roe" } }, requestedBy: null },
    ])
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(p.groupMemberRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 4 } }))
    expect(html).toContain("Pending add requests (2)")
    expect(html).toContain("Ann Lee")
    expect(html).not.toContain("Ann Lee (archived)")
    expect(html).toContain("Bob Roe (archived)")
    expect(html).toContain("Liz")
    expect(html).toContain("a removed login")
  })

  it("keeps an archived group's requests visible to staff so they can still reject them (#1193)", async () => {
    p.groupMemberRequest.findMany.mockResolvedValue([
      { id: 11, person: { firstName: "Ann", lastName: "Lee", archivedAt: null, family: { name: "Lee" } }, requestedBy: null },
    ])
    p.group.findUnique.mockResolvedValue({ ...group, archivedAt: new Date("2026-01-01") })
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(html).toContain("Pending add requests (1)")
    expect(html).toContain("Reject")
  })

  it.each(["VIEWER"])("does not load or show pending requests for non-manager %s", async (role) => {
    p.groupMemberRequest.findMany.mockResolvedValue([
      { id: 11, person: { firstName: "Ann", lastName: "Lee", archivedAt: null, family: { name: "Lee" } }, requestedBy: null },
    ])
    as(role)
    expect(renderToStaticMarkup(await GroupPage(params("4")))).not.toContain("Pending add requests")
    expect(p.groupMemberRequest.findMany).not.toHaveBeenCalled()
  })

  it("disables Approve (reason shown) when memberships is off, and for an archived group (#1193)", async () => {
    const req = [{ id: 1, person: { firstName: "Ann", lastName: "Lee", archivedAt: null, family: { name: "Lee" } }, requestedBy: null }]
    p.groupMemberRequest.findMany.mockResolvedValue(req)
    const approve = /<button[^>]*disabled=""[^>]*>Approve<\/button>/
    const reject = /<button[^>]*disabled=""[^>]*>Reject<\/button>/
    const on = renderToStaticMarkup(await GroupPage(params("4")))
    expect(on).not.toContain("Approving is unavailable")
    expect(on).not.toMatch(approve)
    ;(isFeatureOn as jest.Mock).mockResolvedValue(false)
    const off = renderToStaticMarkup(await GroupPage(params("4")))
    expect(off).toContain("Approving is unavailable while the Membership forms feature is off")
    expect(off).toMatch(approve)
    expect(off).not.toMatch(reject)
    ;(isFeatureOn as jest.Mock).mockResolvedValue(true)
    p.group.findUnique.mockResolvedValue({ ...group, archivedAt: new Date("2026-01-01") })
    const archived = renderToStaticMarkup(await GroupPage(params("4")))
    expect(archived).toContain("Approving is unavailable for an archived group")
    expect(archived).toMatch(approve)
  })

  it("manager sees edit, members editable and leader logins", async () => {
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(html).toContain("Choir")
    expect(html).toContain("/groups/4/edit")
    expect(html).toContain("Members (1)")
    expect(html).toContain('data-ro="false"')
    expect(html).toContain("Liz:true")
    expect(html).toContain("Old:false")
    expect(listAssignableOrganisers).toHaveBeenCalled()
  })

  it("manager sees pending add requests with names, requester fallback and archived label", async () => {
    p.groupMemberRequest.findMany.mockResolvedValue([
      { id: 1, person: { firstName: "Ann", lastName: "Lee", archivedAt: null, family: { name: "Lee" } }, requestedBy: { name: "Liz" } },
      { id: 2, person: { firstName: "Bob", lastName: "Ray", archivedAt: new Date(), family: { name: "Ray" } }, requestedBy: null },
    ])
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(html).toContain("Pending add requests (2)")
    expect(html).toContain("Ann Lee")
    expect(html).toContain("requested by Liz")
    expect(html).toContain("Bob Ray (archived)")
    expect(html).toContain("requested by a removed login")
    expect(p.groupMemberRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 4 } }))
  })

  it("viewer sees read-only members and no leader data", async () => {
    as("VIEWER")
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(html).toContain('data-ro="true"')
    expect(html).not.toContain("Leader logins")
    expect(html).not.toContain("/edit")
    expect(p.groupLeaderAccess.findMany).not.toHaveBeenCalled()
    expect(listAssignableOrganisers).not.toHaveBeenCalled()
  })

  it("archived group shows Restore and is read-only for managers", async () => {
    p.group.findUnique.mockResolvedValue({ ...group, archivedAt: new Date() })
    const html = renderToStaticMarkup(await GroupPage(params("4")))
    expect(html).toContain("Archived")
    expect(html).toContain("RestoreStub")
    expect(html).toContain('data-ro="true"')
    expect(html).not.toContain("/groups/4/edit")
    expect(listAssignableOrganisers).not.toHaveBeenCalled()
  })
})

describe("/groups/[id]/edit and /groups/new", () => {
  it("edit: non-managers go to the list; bad id, missing or archived 404", async () => {
    as("VIEWER")
    await expect(EditGroupPage(params("4"))).rejects.toThrow("NEXT_REDIRECT /groups")
    as("ADMIN")
    await expect(EditGroupPage(params("abc"))).rejects.toThrow("NEXT_NOT_FOUND")
    p.group.findUnique.mockResolvedValue(null)
    await expect(EditGroupPage(params("4"))).rejects.toThrow("NEXT_NOT_FOUND")
    p.group.findUnique.mockResolvedValue({ ...group, archivedAt: new Date() })
    await expect(EditGroupPage(params("4"))).rejects.toThrow("NEXT_NOT_FOUND")
  })

  it("edit: renders the form and archive button for a live group", async () => {
    const html = renderToStaticMarkup(await EditGroupPage(params("4")))
    expect(html).toContain("edit Choir")
    expect(html).toContain("ArchiveStub")
  })

  it("new: managers only", async () => {
    expect(renderToStaticMarkup(await NewGroupPage())).toContain("create form")
    as("VIEWER")
    await expect(NewGroupPage()).rejects.toThrow("NEXT_REDIRECT /groups")
    as()
    await expect(NewGroupPage()).rejects.toThrow("NEXT_REDIRECT /groups")
  })
})
