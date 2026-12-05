// Response-side allowlist for stored image bytes (gemini-nightly,
// defense in depth). Upload already restricts EventImage.mimeType to this
// same set (src/lib/actions/event.ts ALLOWED_IMAGE_MIME), but the serving
// route trusts the DB value verbatim as a `Content-Type` header — a value
// written by any other path (direct DB edit, a future writer that forgets
// the upload guard) could set something like `image/svg+xml` or
// `text/html`, which a browser will happily execute inline (stored XSS).
// Falling back to `application/octet-stream` for anything outside this
// raster allowlist means an unsafe stored mimeType downloads instead of
// rendering/executing.
const SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
])

export function safeImageContentType(mimeType: string): string {
  return SAFE_IMAGE_MIME_TYPES.has(mimeType) ? mimeType : "application/octet-stream"
}

/**
 * Sniff an image's real type from its leading magic bytes, ignoring any
 * client-declared MIME type.
 * @param bytes the raw upload bytes
 * @returns the detected MIME type, or null when not PNG/JPEG/WebP
 */
export function sniffImageMime(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  const startsWith = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b)
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg"
  // RIFF....WEBP
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp"
  return null
}
