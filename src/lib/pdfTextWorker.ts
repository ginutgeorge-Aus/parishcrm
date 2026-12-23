import { Worker } from "node:worker_threads"

/** Default wall-clock budget for extracting text from an uploaded PDF. */
export const PDF_EXTRACT_TIMEOUT_MS = 20_000

/** V8 old-space cap (MB) for the extraction worker, so a hostile file cannot exhaust server memory. */
const PDF_WORKER_MAX_HEAP_MB = 512

/** Thrown when PDF text extraction exceeds its time budget (the worker is terminated). */
export class PdfExtractTimeoutError extends Error {
  /** @param timeoutMs - the budget that was exceeded */
  constructor(timeoutMs: number) {
    super(`PDF text extraction exceeded ${timeoutMs}ms`)
    this.name = "PdfExtractTimeoutError"
  }
}

/**
 * Worker body, run as eval'd CommonJS so it needs no separate bundled file
 * (Next cannot bundle a worker entry). `unpdf` is a server-external package, so
 * the dynamic import resolves from node_modules at runtime.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads")
import("unpdf")
  .then(({ extractText }) => extractText(new Uint8Array(workerData.buffer), { mergePages: false }))
  .then(({ text }) => parentPort.postMessage({ ok: true, text: text.join("\\n") }))
  .catch((e) => parentPort.postMessage({ ok: false, error: e && e.message ? e.message : String(e) }))
`

/**
 * Extract text from a PDF inside a worker thread with a hard time budget.
 * A malformed or pathological PDF can pin the CPU in the PDF parser; running it
 * off the main thread keeps the app responsive, and on timeout the worker is
 * terminated outright.
 *
 * @param buffer - the PDF bytes (copied to the worker)
 * @param timeoutMs - wall-clock budget before the worker is killed
 * @returns the page texts joined by newlines
 * @throws PdfExtractTimeoutError when the budget is exceeded; Error on any parse failure
 */
export function extractPdfTextBudgeted(buffer: Buffer, timeoutMs: number = PDF_EXTRACT_TIMEOUT_MS): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // Copy into a standalone ArrayBuffer (Buffer may be a view onto a pooled one).
    const bytes = new Uint8Array(buffer).buffer
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { buffer: bytes },
      resourceLimits: { maxOldGenerationSizeMb: PDF_WORKER_MAX_HEAP_MB },
    })
    let settled = false
    /** Settle once, then make sure the worker is gone. */
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new PdfExtractTimeoutError(timeoutMs))), timeoutMs)
    worker.once("message", (msg: { ok: boolean; text?: string; error?: string }) =>
      finish(() => (msg.ok ? resolve(msg.text ?? "") : reject(new Error(msg.error ?? "PDF parse failed"))))
    )
    worker.once("error", (e) => finish(() => reject(e)))
    worker.once("exit", (code) => finish(() => reject(new Error(`PDF worker exited with code ${code}`))))
  })
}
