/**
 * Read the `file` field of a multipart request without letting a malformed body, a
 * text value in `file`, or an oversized file surface as a 500 (AUD-2-16).
 *
 * @param req The incoming request.
 * @param opts `maxBytes`: reject a larger file with status 413.
 * @returns The uploaded file and the full form data (for the other fields), or an error
 *   message with the HTTP status to return to the client.
 */
export async function readUploadFile(
  req: Request,
  opts: { maxBytes?: number } = {},
): Promise<{ file: File; formData: FormData } | { error: string; status: 400 | 413 }> {
  let formData: FormData
  try {
    formData = await req.formData()
  } catch {
    return { error: "Invalid request body", status: 400 }
  }
  const file = formData.get("file")
  if (!(file instanceof File)) return { error: "No file provided", status: 400 }
  if (opts.maxBytes !== undefined && file.size > opts.maxBytes) {
    const MIB = 1024 * 1024
    const limit = opts.maxBytes % MIB === 0 ? `${opts.maxBytes / MIB}MB` : `${opts.maxBytes} bytes`
    return { error: `File too large (max ${limit})`, status: 413 }
  }
  return { file, formData }
}
