import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }))
jest.mock("@/lib/clientIp", () => ({ resolveClientIp: jest.fn(() => ({ ip: "1.1.1.1", key: "1.1.1.1" })) }))
jest.mock("@/lib/rosterConfirm", () => ({ previewRosterResponse: jest.fn() }))
jest.mock("@/lib/actions/rosterRespond", () => ({ respondToRoster: jest.fn() }))

import { previewRosterResponse } from "@/lib/rosterConfirm"
import RosterRespondPage from "@/app/(public)/roster/respond/[token]/page"

const preview = previewRosterResponse as jest.Mock
const VALID = "a".repeat(10) + "." + "b".repeat(10)
const base = { ok: true, role: "Reader", title: "Sunday Divine Liturgy", date: new Date(Date.UTC(2026, 10, 1)) }

const render = async (token: string) =>
  renderToStaticMarkup(await RosterRespondPage({ params: Promise.resolve({ token }) }))

beforeEach(() => jest.clearAllMocks())

it("shows the generic message without a lookup for a malformed token", async () => {
  const html = await render("not a token")
  expect(html).toContain("not valid or has expired")
  expect(preview).not.toHaveBeenCalled()
})

it("shows the generic message when the preview fails", async () => {
  preview.mockResolvedValue({ ok: false })
  expect(await render(VALID)).toContain("not valid or has expired")
})

it("shows the rate-limit message when limited", async () => {
  preview.mockResolvedValue({ ok: false, limited: true })
  expect(await render(VALID)).toContain("Too many requests")
})

it("renders a confirm button for a pending confirm link", async () => {
  preview.mockResolvedValue({ ...base, action: "confirm", status: "PENDING" })
  const html = await render(VALID)
  expect(html).toContain("Sunday Divine Liturgy")
  expect(html).toContain("Reader")
  expect(html).toContain("Confirm I will serve")
})

it("renders a decline button for a pending decline link", async () => {
  preview.mockResolvedValue({ ...base, action: "decline", status: "PENDING" })
  expect(await render(VALID)).toContain("I cannot serve")
})

it("thanks an already confirmed person with no button", async () => {
  preview.mockResolvedValue({ ...base, action: "confirm", status: "CONFIRMED" })
  const html = await render(VALID)
  expect(html).toContain("you are confirmed")
  expect(html).not.toContain("<button")
})

it("acknowledges an already declined person on a decline link", async () => {
  preview.mockResolvedValue({ ...base, action: "decline", status: "DECLINED" })
  const html = await render(VALID)
  expect(html).toContain("we have recorded that you cannot serve")
  expect(html).not.toContain("<button")
})

it("locks a confirm link once declined", async () => {
  preview.mockResolvedValue({ ...base, action: "confirm", status: "DECLINED" })
  const html = await render(VALID)
  expect(html).toContain("already told us you cannot serve")
  expect(html).not.toContain("<button")
})
