/** @jest-environment node */
import { isValidSignatureDataUrl } from "@/lib/signatureImage"
import { sniffImageMime } from "@/lib/imageContentType"

describe("isValidSignatureDataUrl", () => {
  it("accepts real png and jpeg", () => {
    expect(isValidSignatureDataUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")).toBe(true)
    expect(isValidSignatureDataUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(true)
  })
  it("rejects wrong type, mismatched bytes, non-base64", () => {
    expect(isValidSignatureDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false)
    expect(isValidSignatureDataUrl("data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUg==")).toBe(false)
    expect(isValidSignatureDataUrl("data:image/png;base64,AAAA")).toBe(false)
    expect(isValidSignatureDataUrl("data:image/png,<svg>")).toBe(false)
  })
})

describe("sniffImageMime", () => {
  it("detects png, jpeg, webp", () => {
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png")
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg")
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp")
  })
  it("rejects svg, gif, junk and empty", () => {
    expect(sniffImageMime(new Uint8Array(Buffer.from("<svg xmlns=")))).toBeNull()
    expect(sniffImageMime(new Uint8Array(Buffer.from("GIF89a")))).toBeNull()
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x00]))).toBeNull()
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0x00]))).toBeNull()
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull()
    expect(sniffImageMime(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(sniffImageMime(new Uint8Array())).toBeNull()
  })
})
