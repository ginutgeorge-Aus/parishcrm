import { sniffImageMime } from "@/lib/imageContentType"

/**
 * Check a public-form signature data URL: PNG or JPEG only (no SVG/GIF/WebP),
 * base64-encoded, and the decoded bytes must carry the matching magic bytes.
 * @param dataUrl the untrusted `data:` URL from the client
 * @returns true when it is a genuine PNG or JPEG data URL
 */
export function isValidSignatureDataUrl(dataUrl: string): boolean {
  const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)
  if (!m) return false
  // Only the header is needed; 16 base64 chars decode to 12 bytes.
  const head = new Uint8Array(Buffer.from(m[2].slice(0, 16), "base64"))
  return sniffImageMime(head) === m[1]
}
