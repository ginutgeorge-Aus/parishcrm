/**
 * @jest-environment node
 */
import { extractPdfTextBudgeted, PdfExtractTimeoutError } from "@/lib/pdfTextWorker"

describe("extractPdfTextBudgeted", () => {
  it("rejects with a timeout error when the budget is exceeded", async () => {
    await expect(extractPdfTextBudgeted(Buffer.from("%PDF-1.4 junk"), 1)).rejects.toBeInstanceOf(PdfExtractTimeoutError)
  })

  it("rejects with a plain error (not a timeout) for an unreadable PDF", async () => {
    const err = await extractPdfTextBudgeted(Buffer.from("%PDF-1.4 not really a pdf"), 15_000).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PdfExtractTimeoutError)
  })
})
