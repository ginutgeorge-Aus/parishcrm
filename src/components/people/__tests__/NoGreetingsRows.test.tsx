import { render, screen } from "@testing-library/react"
import { AnniversariesClient } from "../AnniversariesClient"
import { BirthdaysClient } from "../BirthdaysClient"

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock("@/lib/actions/anniversary", () => ({ sendAnniversaryEmail: jest.fn(), sendAnniversaryEmailsBulk: jest.fn() }))
jest.mock("@/lib/actions/birthday", () => ({ sendBirthdayEmail: jest.fn(), sendBirthdayEmailsBulk: jest.fn() }))

describe("#1253 no-greetings rows are blocked", () => {
  it("anniversary row shows No greetings, send disabled, not counted for bulk", () => {
    render(<AnniversariesClient windowDays={7} canEdit rows={[
      { familyId: 1, names: "Sam and Pat", family: "Fam", date: "15/06", years: 6, daysUntil: 0, hasEmail: true, emailConsent: true, noGreetings: true },
    ]} />)
    expect(screen.getAllByText("No greetings").length).toBeGreaterThan(0)
    for (const b of screen.getAllByRole("button", { name: "Send" })) expect(b).toBeDisabled()
    expect(screen.getByRole("button", { name: /Send all due today \(0\)/ })).toBeInTheDocument()
  })
  it("birthday row shows No greetings, send disabled, not counted for bulk", () => {
    render(<BirthdaysClient windowDays={7} canEdit rows={[
      { id: 1, name: "Sam X", family: "Fam", dob: "15/06", ageTurning: 30, daysUntil: 0, hasEmail: true, emailConsent: true, noGreetings: true },
    ]} />)
    expect(screen.getAllByText("No greetings").length).toBeGreaterThan(0)
    for (const b of screen.getAllByRole("button", { name: "Send" })) expect(b).toBeDisabled()
    expect(screen.getByRole("button", { name: /Send all due today \(0\)/ })).toBeInTheDocument()
  })
})
