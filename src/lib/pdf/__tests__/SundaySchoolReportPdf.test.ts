/** @jest-environment node */
import { inflateSync } from "zlib"
import { columnGroups, renderSundaySchoolReportPdf } from "@/lib/pdf/SundaySchoolReportPdf"

/** Text drawn on each page: inflate every content stream and decode its hex text operands. */
function pageTexts(pdf: Buffer): string[] {
  const out: string[] = []
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  const src = pdf.toString("latin1")
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let body: string
    try {
      body = inflateSync(Buffer.from(m[1], "latin1")).toString("latin1")
    } catch {
      continue
    }
    if (!/\bTJ\b|\bTj\b/.test(body)) continue
    out.push([...body.matchAll(/<([0-9a-fA-F]+)>/g)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join(" "))
  }
  return out
}

/** Real page count, so a blank page (no text operators, skipped by pageTexts) cannot hide a missing header. */
function pageCount(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length
}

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
  it("pages long tables onto several pages and repeats the header row on each", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => [`Student ${i}`, "1", "0", "0", "0", "100%"])
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers: ["Student", "HdrP", "HdrL", "HdrA", "HdrU", "HdrR"], rows }, "Example Church", "x")
    const pages = pageTexts(pdf)
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.length).toBe(pageCount(pdf))
    for (const p of pages) expect(p).toContain("HdrP")
  })
  it("caps a huge header so repeated headers still leave room for data rows", async () => {
    const headers = ["Student", "HDRMARK" + "\n".repeat(78) + "B"]
    const rows = Array.from({ length: 60 }, (_, i) => [`Stu${i}`, "1"])
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers, rows }, "Example Church", "x")
    const pages = pageTexts(pdf)
    const text = pages.join(" ").replace(/\s+/g, "")
    expect(text).toContain("Stu59")
    expect(text).toContain("Stu0")
    // The capped header is still repeated on every page, including the data-only continuation pages.
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.length).toBe(pageCount(pdf))
    for (const p of pages) expect(p.replace(/\s+/g, "")).toContain("HDRMARK")
  })
  it("prints the truncation note", async () => {
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers: ["Student", "P"], rows: [["Ann", "1"]], note: "Truncated: NOTEMARK" }, "Example Church", "x")
    // PDF text extraction can split glyph runs ("NO TEMARK"), so compare without whitespace.
    expect(pageTexts(pdf).join(" ").replace(/\s+/g, "")).toContain("NOTEMARK")
  })
  it("renders 90 columns split into groups with the header repeated over many pages", async () => {
    const headers = ["Student", ...Array.from({ length: 89 }, (_, i) => `Term 1 Bible (12/01/2026) #${i} /100`)]
    const rows = Array.from({ length: 80 }, (_, r) => [`Student ${r}`, ...Array.from({ length: 89 }, () => "90 / 100")])
    rows.push(["word ".repeat(3000), ...Array.from({ length: 89 }, () => "1")])
    const pdf = await renderSundaySchoolReportPdf({ title: "T", headers, rows }, "Example Church", "x")
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF")
    const pages = (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length
    expect(pages).toBeGreaterThan(3)
    // first column group's header label recurs on every continuation page of that group
    expect(pageTexts(pdf).filter((t) => t.includes("#0 /100")).length).toBeGreaterThan(1)
  })
})
