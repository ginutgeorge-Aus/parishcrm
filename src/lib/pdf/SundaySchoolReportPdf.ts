// PDF renderer for Sunday School class reports: church-name header, title, then a
// plain table (pdfkit imperative layout, same fonts/palette as the other PDFs).
import PDFDocument from "pdfkit"
import type { ReportTable } from "@/lib/sundaySchoolReports"
import { drawTextLetterhead } from "@/lib/pdf/textLetterhead"
import { PRIMARY_HEX, ACCENT_HEX, SLATE_700, SLATE_500, BORDER } from "@/lib/theme/palette"

const MARGIN = 40

/** Narrowest score/data column (pt) before the columns are split into several tables. */
const MIN_COL_W = 44

/**
 * Split the non-first column indexes into groups so each group's columns are at
 * least MIN_COL_W wide once the first column takes 30% of the content width.
 * @param n total column count (including the first)
 * @param contentW usable page width
 * @returns groups of column indexes (each group is drawn with column 0 repeated)
 */
export function columnGroups(n: number, contentW: number): number[][] {
  if (n <= 1) return [[0]]
  const perGroup = Math.max(1, Math.floor((contentW * 0.7) / MIN_COL_W))
  const groups: number[][] = []
  for (let i = 1; i < n; i += perGroup) groups.push(Array.from({ length: Math.min(perGroup, n - i) }, (_, k) => i + k))
  return groups
}

/**
 * Draw the header and table onto a pdfkit document, paging as needed. Wide tables
 * are split into column groups (first column repeated), the header row repeats on
 * every continuation page, and a row taller than a page is truncated with an ellipsis.
 * @param doc the document
 * @param t the table
 * @param church church name for the header
 * @param subtitle line under the title (date range)
 */
function draw(doc: PDFKit.PDFDocument, t: ReportTable, church: string, subtitle: string): void {
  const contentW = doc.page.width - MARGIN * 2
  const bottom = () => doc.page.height - doc.page.margins.bottom
  const ruleY = drawTextLetterhead(doc, church, "", MARGIN, MARGIN, contentW)
  doc.moveTo(MARGIN, ruleY).lineWidth(1.5).strokeColor(ACCENT_HEX).lineTo(MARGIN + contentW, ruleY).stroke()
  doc.font("Helvetica-Bold").fontSize(13).fillColor(PRIMARY_HEX).text(t.title, MARGIN, ruleY + 14, { width: contentW })
  doc.font("Helvetica").fontSize(9).fillColor(SLATE_500).text(subtitle, MARGIN, doc.y + 2, { width: contentW })
  doc.y += 10

  const groups = columnGroups(t.headers.length, contentW)
  groups.forEach((group, gi) => {
    if (gi > 0) {
      doc.addPage()
      doc.y = MARGIN
    }
    const cols = t.headers.length > 1 ? [0, ...group] : [0]
    const pick = (cells: string[]) => cols.map((c) => cells[c] ?? "")
    const headers = pick(t.headers)
    // First column wider (names / dates); the rest share the remainder.
    const n = headers.length
    const first = n > 1 ? contentW * 0.3 : contentW
    const rest = n > 1 ? (contentW - first) / (n - 1) : 0
    const widths = headers.map((_, i) => (i === 0 ? first : rest))
    const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((a, b) => a + b, 0))

    const row = (cells: string[], bold: boolean, repeatHeader = true) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5)
      const maxH = bottom() - MARGIN
      // A header may take at most a third of the page so a repeated header always leaves room for a data row.
      let h = Math.min(bold ? maxH / 3 : maxH, Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - 6 }))) + 6)
      if (doc.y + h > bottom()) {
        doc.addPage()
        doc.y = MARGIN
        if (repeatHeader && !bold) row(headers, true, false)
        h = Math.min(h, bottom() - doc.y)
      }
      const y = doc.y
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5).fillColor(bold ? PRIMARY_HEX : SLATE_700)
      cells.forEach((c, i) => doc.text(c, xs[i] + 3, y + 3, { width: widths[i] - 6, height: h - 6, ellipsis: true }))
      doc.moveTo(MARGIN, y + h).lineWidth(0.5).strokeColor(BORDER).lineTo(MARGIN + contentW, y + h).stroke()
      doc.y = y + h
    }
    row(headers, true)
    if (t.rows.length === 0) row(["No data for this range."], false)
    for (const r of t.rows) row(pick(r), false)
  })
  if (t.note) {
    if (doc.y + 30 > bottom()) {
      doc.addPage()
      doc.y = MARGIN
    }
    doc.font("Helvetica-Oblique").fontSize(9).fillColor(SLATE_500).text(t.note, MARGIN, doc.y + 8, { width: contentW })
  }
}

/**
 * Render a report table as a PDF (A4, landscape when the table has many columns).
 * @param t the table
 * @param church church name for the header
 * @param subtitle line under the title (date range)
 * @returns the PDF bytes
 */
export function renderSundaySchoolReportPdf(t: ReportTable, church: string, subtitle: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", layout: t.headers.length > 6 ? "landscape" : "portrait", margin: MARGIN })
    const chunks: Buffer[] = []
    doc.on("data", (c: Buffer) => chunks.push(c))
    doc.on("end", () => resolve(Buffer.concat(chunks)))
    doc.on("error", reject)
    draw(doc, t, church, subtitle)
    doc.end()
  })
}
