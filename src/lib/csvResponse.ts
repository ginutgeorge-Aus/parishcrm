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
  const base = filename.replace(/\.csv$/i, "")
  const safe = `${base.split(/[^A-Za-z0-9._-]+/).filter(Boolean).join("-") || filenameSlug(base, "export")}.csv`
  const headers: Record<string, string> = {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${safe}"`,
    "cache-control": "no-store",
  }
  if (opts.truncated) headers["x-export-truncated"] = "true"
  return new NextResponse(csv.startsWith("\uFEFF") ? csv : `\uFEFF${csv}`, { headers })
}
