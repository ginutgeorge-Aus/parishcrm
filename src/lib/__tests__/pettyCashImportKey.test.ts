/** @jest-environment node */
// importKey holds a keyed digest of the payee/donor text, never the text itself.
import { dedupeKey, hashStoredImportKey, hasPlaintextImportKey } from "@/lib/pettyCashImportKey"

const base = { date: new Date("2025-09-07T00:00:00Z"), type: "expense" as const, accountId: 3, amount: "12.50" }
const LEGACY = "2025-09-07|expense|3|1250|example shop | unit 2"

describe("hashStoredImportKey", () => {
  it("rewrites a legacy key to the form a fresh import computes", () => {
    expect(hashStoredImportKey(LEGACY)).toBe(dedupeKey({ ...base, text: "Example Shop | Unit 2" }))
  })

  it("keeps the repeat-line prefix", () => {
    expect(hashStoredImportKey(`occurrence:2:${LEGACY}`)).toBe(`occurrence:2:${hashStoredImportKey(LEGACY)}`)
  })

  it("is idempotent and leaves empty-text or unrecognised keys alone", () => {
    const hashed = hashStoredImportKey(LEGACY)
    expect(hashStoredImportKey(hashed)).toBe(hashed)
    expect(hashStoredImportKey("2025-09-07|receipt|1|500|")).toBe("2025-09-07|receipt|1|500|")
    expect(hashStoredImportKey("k1")).toBe("k1")
  })

  it("reports which keys still hold text", () => {
    expect(hasPlaintextImportKey(LEGACY)).toBe(true)
    expect(hasPlaintextImportKey(hashStoredImportKey(LEGACY))).toBe(false)
    expect(hasPlaintextImportKey("2025-09-07|receipt|1|500|")).toBe(false)
  })
})

describe("dedupeKey", () => {
  it("does not embed the payee/donor text", () => {
    const base = { date: new Date("2025-09-07T00:00:00Z"), type: "receipt" as const, accountId: 1, amount: 122 }
    const key = dedupeKey({ ...base, text: "  Amy Taylor " })
    expect(key).toMatch(/^2025-09-07\|receipt\|1\|12200\|h:[0-9a-f]{64}$/)
    expect(key.toLowerCase()).not.toContain("amy")
    expect(key).toBe(dedupeKey({ ...base, text: "amy taylor" }))
    expect(key).not.toBe(dedupeKey({ ...base, text: "ann taylor" }))
  })

  it("is stable across equal entries and varies by field", () => {
    const a = dedupeKey({ date: new Date("2025-09-07T00:00:00Z"), type: "receipt", accountId: 1, amount: 122, text: "" })
    const b = dedupeKey({ date: new Date("2025-09-07T00:00:00Z"), type: "receipt", accountId: 1, amount: 122, text: "" })
    const c = dedupeKey({ date: new Date("2025-09-07T00:00:00Z"), type: "receipt", accountId: 1, amount: 50, text: "" })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })

  it("keys on exact integer cents, so string, number and Decimal amounts collide", () => {
    const base = { date: new Date("2025-09-07T00:00:00Z"), type: "receipt" as const, accountId: 1, text: "" }
    const fromString = dedupeKey({ ...base, amount: "122.00" })
    const fromNumber = dedupeKey({ ...base, amount: 122 })
    const fromDecimal = dedupeKey({ ...base, amount: { toString: () => "122.00" } })
    expect(fromString).toBe(fromNumber)
    expect(fromDecimal).toBe(fromNumber)
  })
})
