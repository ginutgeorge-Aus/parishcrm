/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import Page from "@/app/(organiser)/my-events/[id]/registrations/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { canManageEvent } from "@/lib/eventManager"
import { findComponent } from "@/test-utils/reactTree"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => { throw new Error("REDIRECT") }),
  notFound: jest.fn(() => { throw new Error("NOTFOUND") }),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    event: { findUnique: jest.fn() },
    registration: { groupBy: jest.fn(), aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: null } }), count: jest.fn().mockResolvedValue(0) },
    paymentReminderSend: { groupBy: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}))
jest.mock("@/lib/eventManager", () => ({ canManageEvent: jest.fn() }))
jest.mock("@/lib/crypto", () => ({
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/components/events/RegistrationStats", () => ({ RegistrationStats: () => null }))
jest.mock("@/components/events/RegistrationsTable", () => ({ RegistrationsTable: () => null }))
jest.mock("@/components/events/ExportButtons", () => ({ ExportButtons: () => null }))
jest.mock("@/components/events/SendPaymentRemindersClient", () => ({ SendPaymentRemindersClient: () => null }))

// A Server Component's return value is an unevaluated React element tree —
// mocking the child as jest.fn() never records a call unless something
// actually renders the tree. Walk it directly to find a given component's
// props instead.
function findElement(node: unknown, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== "object") return null
  const el = node as { type?: unknown; props?: { children?: unknown; actions?: unknown } }
  if (el.type === type) return el as { props: Record<string, unknown> }
  // PageHeader takes its buttons through the `actions` prop, not as children.
  const children = [el.props?.children, el.props?.actions].flat()
  for (const child of children) {
    const found = findElement(child, type)
    if (found) return found
  }
  return null
}

const mockEvent = {
  id: 1,
  title: "Church Camp",
  slug: "church-camp",
  date: new Date("2025-01-01"),
  recursLabel: null,
  ticketTypes: [],
  registrations: [],
  _count: { registrations: 0 },
}

const pendingReg = {
  id: 201,
  firstName: "Casey",
  lastName: "Pending",
  email: "enc:casey@example.com",
  phone: null,
  totalAmount: 30,
  paymentStatus: "PENDING",
  items: [],
}

const cancelledReg = {
  id: 202,
  firstName: "Jordan",
  lastName: "Cancelled",
  email: "enc:jordan@example.com",
  phone: null,
  totalAmount: 15,
  paymentStatus: "CANCELLED",
  items: [],
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(canManageEvent as jest.Mock).mockResolvedValue(true)
  ;(prisma.registration.groupBy as jest.Mock).mockResolvedValue([])
  ;(prisma.paymentReminderSend.groupBy as jest.Mock).mockResolvedValue([])
})

it("redirects an unauthenticated user", async () => {
  ;(auth as jest.Mock).mockResolvedValue(null)
  await expect(Page({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("REDIRECT")
})

it("notFound when the organiser doesn't manage this event (IDOR)", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(canManageEvent as jest.Mock).mockResolvedValue(false)
  await expect(Page({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("NOTFOUND")
  expect(prisma.event.findUnique).not.toHaveBeenCalled()
})

it("renders for an assigned organiser", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(mockEvent)
  const ui = await Page({ params: Promise.resolve({ id: "1" }) })
  expect(findComponent(ui, "RegistrationsTable")?.props).toMatchObject({ eventId: 1, canEdit: false, total: 0 })
  expect(findComponent(ui, "RegistrationStats")?.props).toMatchObject({ total: 0 })
})

it("notFound when event missing", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(null)
  await expect(Page({ params: Promise.resolve({ id: "1" }) })).rejects.toThrow("NOTFOUND")
})

it("notFound for a non-numeric id", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  await expect(Page({ params: Promise.resolve({ id: "abc" }) })).rejects.toThrow("NOTFOUND")
  expect(prisma.event.findUnique).not.toHaveBeenCalled()
})

// the organiser page had no `take` cap on registrations (unlike the
// admin twin's EVENT_REGISTRATIONS_CAP), so a high-volume event would
// decrypt/ship every registration with no bound.
it("caps the registrations query at 2000 rows, like the admin twin", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(mockEvent)
  await Page({ params: Promise.resolve({ id: "1" }) })
  const call = (prisma.event.findUnique as jest.Mock).mock.calls[0][0]
  expect(call.include.registrations.take).toBe(2000)
})

it("computes headline stats from a DB rollup, not the capped in-memory list", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({
    ...mockEvent,
    _count: { registrations: 5000 },
  })
  ;(prisma.registration.groupBy as jest.Mock).mockResolvedValue([
    { paymentStatus: "PAID", _count: { _all: 4000 }, _sum: { totalAmount: "100000" } },
    { paymentStatus: "CANCELLED", _count: { _all: 1000 }, _sum: { totalAmount: null } },
  ])
  const { RegistrationsTable } = jest.requireMock("@/components/events/RegistrationsTable") as {
    RegistrationsTable: unknown
  }
  const ui = await Page({ params: Promise.resolve({ id: "1" }) })
  const found = findElement(ui, RegistrationsTable)
  expect(found?.props.total).toBe(5000)
})

it("builds reminderRows from PENDING registrations with decrypted email + merged lastRemindedAt", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({
    ...mockEvent,
    registrations: [pendingReg, cancelledReg],
  })
  ;(prisma.paymentReminderSend.groupBy as jest.Mock).mockResolvedValue([
    { registrationId: 201, _max: { sentAt: new Date("2026-09-01T00:00:00.000Z") } },
  ])
  const { SendPaymentRemindersClient } = jest.requireMock("@/components/events/SendPaymentRemindersClient") as {
    SendPaymentRemindersClient: unknown
  }
  const ui = await Page({ params: Promise.resolve({ id: "1" }) })
  const found = findElement(ui, SendPaymentRemindersClient)
  const rows = found?.props.rows as Array<{
    registrationId: number
    email: string | null
    amountDue: number
    lastRemindedAt: string | null
  }>
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    registrationId: 201,
    email: "casey@example.com",
    amountDue: 30,
    lastRemindedAt: "2026-09-01T00:00:00.000Z",
  })
})

it("passes the card/transfer revenue split to RegistrationStats", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { role: "EVENT_ORGANISER", id: "5" } })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(mockEvent)
  ;(prisma.registration.groupBy as jest.Mock).mockResolvedValue([
    { paymentStatus: "PAID", _count: { _all: 3 }, _sum: { totalAmount: "150.00" } },
  ])
  ;(prisma.registration.aggregate as jest.Mock).mockResolvedValueOnce({ _sum: { totalAmount: "100.00" } })
  const { RegistrationStats } = jest.requireMock("@/components/events/RegistrationStats") as { RegistrationStats: unknown }
  const ui = await Page({ params: Promise.resolve({ id: "1" }) })
  expect(findElement(ui, RegistrationStats)?.props).toEqual(
    expect.objectContaining({ total: 3, paid: 3, revenue: 150, cardRevenue: 100, transferRevenue: 50 }),
  )
})
