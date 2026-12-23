import { render } from "@testing-library/react"
import HelpPage from "../page"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("REDIRECT") }) }))

import { auth } from "@/auth"

const mockAuth = auth as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
})

async function renderFor(role: string) {
  mockAuth.mockResolvedValue({ user: { id: "1", role } })
  const ui = await HelpPage()
  return render(ui).container.textContent ?? ""
}

// People & Families section is gated on canEdit (ADMIN | PASTOR | OFFICE_ADMIN);
// Accounting section is gated on canViewAccounting (ADMIN | PASTOR | AUDITOR | OFFICE_ADMIN).
// Login + Feedback + Events headings are always shown.
const CASES: Array<{ role: string; people: boolean; accounting: boolean }> = [
  { role: "ADMIN", people: true, accounting: true },
  { role: "PASTOR", people: true, accounting: true },
  { role: "OFFICE_ADMIN", people: true, accounting: true },
  { role: "AUDITOR", people: false, accounting: true },
  { role: "VIEWER", people: false, accounting: false },
]

// Fundraisers / Venue usage guidance is gated on canEdit; Check-in on canEditOrOrganise (event organisers check in
// attendees for their own events); Settings on isAdmin.
it.each([
  { role: "ADMIN", checkIn: true, ops: true, settings: true },
  { role: "PASTOR", checkIn: true, ops: true, settings: false },
  { role: "OFFICE_ADMIN", checkIn: true, ops: true, settings: false },
  { role: "EVENT_ORGANISER", checkIn: true, ops: false, settings: false },
  { role: "AUDITOR", checkIn: false, ops: false, settings: false },
  { role: "VIEWER", checkIn: false, ops: false, settings: false },
])("$role: checkIn=$checkIn ops=$ops settings=$settings", async ({ role, checkIn, ops, settings }) => {
  const text = await renderFor(role)
  if (checkIn) expect(text).toContain("Check-in")
  else expect(text).not.toContain("Check-in")
  for (const s of ["Fundraisers", "Venue usage"]) {
    if (ops) expect(text).toContain(s)
    else expect(text).not.toContain(s)
  }
  if (settings) expect(text).toContain("Settings")
  else expect(text).not.toContain("Settings")
})

it.each(CASES)(
  "$role: people=$people accounting=$accounting; always shows Login/Feedback/Events",
  async ({ role, people, accounting }) => {
    const text = await renderFor(role)

    expect(text).toContain("Login")
    expect(text).toContain("Feedback")
    expect(text).toContain("Events")

    if (people) expect(text).toContain("People")
    else expect(text).not.toContain("People")

    if (accounting) expect(text).toContain("Accounting")
    else expect(text).not.toContain("Accounting")
  },
)
