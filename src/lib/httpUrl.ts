/**
 * True only for an absolute `http://` or `https://` URL (AUD-5-43). Other schemes (`javascript:`, `data:`,
 * `mailto:`) are valid URLs but must never be stored or rendered as a public link.
 * @param value candidate URL
 */
export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === "http:" || u.protocol === "https:"
  } catch {
    return false
  }
}
