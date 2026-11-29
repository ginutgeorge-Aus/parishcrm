/** @jest-environment node */
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RosterAssignmentEmail, rosterEmailSubject, type RosterAssignmentData } from "@/lib/emails/RosterAssignmentEmail"

const base: RosterAssignmentData = {
  kind: "assigned",
  churchName: "Test Church",
  firstName: "Jo",
  roleName: "Reader",
  serviceTitle: "Sunday Liturgy",
  serviceWhenLabel: "Sun 6 Dec 2026, 9:00 AM",
  location: "Nave",
  confirmUrl: "https://x.example/roster/respond/a.b",
  declineUrl: "https://x.example/roster/respond/c.d",
}

describe("RosterAssignmentEmail", () => {
  it("renders details and both links", () => {
    const html = renderToStaticMarkup(React.createElement(RosterAssignmentEmail, base))
    for (const s of ["Jo", "Reader", "Sunday Liturgy", "Nave", base.confirmUrl, base.declineUrl, "rostered"]) expect(html).toContain(s)
  })

  it("words the reminder differently and omits an empty location", () => {
    const html = renderToStaticMarkup(React.createElement(RosterAssignmentEmail, { ...base, kind: "reminder", location: undefined }))
    expect(html).toContain("reminder")
    expect(html).not.toContain("Where")
    expect(rosterEmailSubject({ kind: "reminder", serviceTitle: "X" })).toBe("Roster reminder — X")
  })
})
