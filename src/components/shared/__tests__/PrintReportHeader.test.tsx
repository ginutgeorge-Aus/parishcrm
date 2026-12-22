import { render, screen } from "@testing-library/react"
import { PrintReportHeader, formatPrintedOn } from "@/components/shared/PrintReportHeader"

jest.mock("@/lib/emailTemplateStore", () => ({
  getChurchName: jest.fn(async () => "Test Parish"),
}))

describe("PrintReportHeader", () => {
  it("renders church name, title, period and printed-on date", () => {
    render(<PrintReportHeader churchName="Test Parish" title="Trial Balance" period="FY 2025-26" />)
    const header = screen.getByTestId("print-report-header")
    expect(header).toHaveTextContent("Test Parish")
    expect(screen.getByRole("heading", { name: "Trial Balance", hidden: true })).toBeInTheDocument()
    expect(header).toHaveTextContent("FY 2025-26")
    expect(header).toHaveTextContent(/Printed on \d{1,2} [A-Za-z]{3} \d{4}/)
  })

  it("is hidden on screen and omits the period when not given", () => {
    render(<PrintReportHeader churchName="Test Parish" title="Dues" />)
    const header = screen.getByTestId("print-report-header")
    expect(header.className).toContain("hidden")
    expect(header.className).toContain("print:block")
    expect(header.textContent).not.toContain("·")
  })

  it("formats the date in Sydney time", () => {
    // 2026-06-30T20:00Z is already 1 Jul in Sydney (UTC+10).
    expect(formatPrintedOn(new Date("2026-06-30T20:00:00Z"))).toBe("1 JUL 2026")
  })
})
