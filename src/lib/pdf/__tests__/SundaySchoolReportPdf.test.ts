/** @jest-environment node */
import { columnGroups, renderSundaySchoolReportPdf } from "@/lib/pdf/SundaySchoolReportPdf"

describe("renderSundaySchoolReportPdf", () => {
  it("returns a PDF buffer, even for an empty wide table", async () => {
    const full = await renderSundaySchoolReportPdf(
      { title: "Kindy - attendance summary", headers: ["Student", "Present", "Late", "Absent", "Unmarked", "Attendance rate"], rows: [["Ann Adams", "1", "0", "0", "0", "100%"]] },
      "Example Church", "01/01/2026 to 31/12/2026",
    )
    expect(full.length).toBeGreaterThan(0)
    expect(full.subarray(0, 4).toString()).toBe("%PDF")
    const empty = await renderSundaySchoolReportPdf({ title: "T", headers: ["a", "b", "c", "d", "e", "f", "g"], rows: [] }, "Example Church", "x")
    expect(empty.subarray(0, 4).toString()).toBe("%PDF")
  })
  it("pages long tables without error", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => [`Student ${i}`, "1", "0", "0", "0", "100%"])
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers: ["Student", "P", "L", "A", "U", "R"], rows }, "Example Church", "x")
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF")
  })
  it("splits many columns into groups with a minimum width", () => {
    expect(columnGroups(1, 760)).toEqual([[0]])
    expect(columnGroups(6, 760)).toEqual([[1, 2, 3, 4, 5]])
    const g = columnGroups(90, 761.89)
    expect(g.length).toBeGreaterThan(1)
    expect(g.flat()).toEqual(Array.from({ length: 89 }, (_, i) => i + 1))
    expect((761.89 * 0.7) / g[0].length).toBeGreaterThanOrEqual(44)
  })
  it("renders 90 columns, repeated headers over many pages and an over-tall cell", async () => {
    const headers = ["Student", ...Array.from({ length: 89 }, (_, i) => `Term 1 Bible (12/01/2026) #${i} /100`)]
    const rows = Array.from({ length: 80 }, (_, r) => [`Student ${r}`, ...Array.from({ length: 89 }, () => "90 / 100")])
    rows.push(["word ".repeat(3000), ...Array.from({ length: 89 }, () => "1")])
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers, rows }, "Example Church", "x")
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF")
    const pages = (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length
    expect(pages).toBeGreaterThan(3)
  })
})
