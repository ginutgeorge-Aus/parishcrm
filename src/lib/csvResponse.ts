import { NextResponse } from "next/server"
import { filenameSlug } from "@/lib/filenameSlug"

/**
 * Build a CSV download response with the headers every export must share: UTF-8 content type,
 * a leading BOM so Excel decodes non-ASCII text, `no-store`, a safe attachment filename, and
 * `X-Export-Truncated` when the export hit its row cap.
 * @param csv the CSV text
 * @param filename download name; unsafe characters are replaced and `.csv` is appended if missing
 * @param opts `truncated` sets the `X-Export-Truncated` header
 * @returns the response to return from the route
 */
export function csvResponse(csv: string, filename: string, opts: { truncated?: boolean } = {}): NextResponse {
  return new NextResponse(csv.startsWith("\uFEFF") ? csv : `\uFEFF${csv}`, { headers: csvHeaders(filename, opts) })
}

/**
 * Like {@link csvResponse} but streams the body, so the server never holds the whole file.
 * The caller's stream must emit the BOM-less CSV text as UTF-8 bytes; the BOM is prepended here.
 * @param chunks UTF-8 encoded CSV chunks
 * @param filename download name (sanitised as in `csvResponse`)
 * @param opts `truncated` sets the `X-Export-Truncated` header (must be known before streaming starts)
 * @returns the streaming response to return from the route
 */
export function csvStreamResponse(
  chunks: ReadableStream<Uint8Array>,
  filename: string,
  opts: { truncated?: boolean } = {},
): NextResponse {
  const bom = new TextEncoder().encode("\uFEFF")
  const reader = chunks.getReader()
  let sentBom = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentBom) {
        sentBom = true
        controller.enqueue(bom)
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new NextResponse(body, { headers: csvHeaders(filename, opts) })
}

/**
 * Shared download headers for CSV responses.
 * @param filename requested download name
 * @param opts `truncated` adds `X-Export-Truncated`
 * @returns header map
 */
function csvHeaders(filename: string, opts: { truncated?: boolean }): Record<string, string> {
  const base = filename.replace(/\.csv$/i, "")
  const safe = `${base.split(/[^A-Za-z0-9._-]+/).filter(Boolean).join("-") || filenameSlug(base, "export")}.csv`
  const headers: Record<string, string> = {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${safe}"`,
    "cache-control": "no-store",
  }
  if (opts.truncated) headers["x-export-truncated"] = "true"
  return headers
}
