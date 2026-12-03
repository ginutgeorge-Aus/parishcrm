/** @jest-environment node */
import { parseOptimisticEditVersion } from "@/lib/validation"

/**
 * Builds a FormData with an optional editVersion field.
 * @param v - Field value, or undefined to omit it.
 * @returns The form data.
 */
function fd(v?: string): FormData {
  const f = new FormData()
  if (v !== undefined) f.set("editVersion", v)
  return f
}

describe("parseOptimisticEditVersion (AUD-4-16)", () => {
  it("parses a non-negative integer", () => {
    expect(parseOptimisticEditVersion(fd("0"))).toBe(0)
    expect(parseOptimisticEditVersion(fd("12"))).toBe(12)
  })
  it.each(["", "-1", "1.5", "abc", "99999999999"])("rejects %j", (v) => {
    expect(parseOptimisticEditVersion(fd(v))).toBeNull()
  })
  it("returns null when absent", () => {
    expect(parseOptimisticEditVersion(fd())).toBeNull()
  })
})
