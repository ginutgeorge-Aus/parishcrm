/** @jest-environment node */
import { mergeDraftSelections } from "@/lib/bankImportDraft"
import type { ReviewRow } from "@/lib/bankTypes"

const base = {
  bankRef: "R1",
  description: "ACME",
  details: "",
  amount: "10.00",
  type: "EXPENSE",
  date: "2026-01-01",
  skip: false,
  isDuplicate: false,
  isPossibleDuplicate: false,
  familyId: null,
  personId: null,
  fromPettyCash: false,
} as unknown as ReviewRow

describe("mergeDraftSelections provenance", () => {
  it("does not flag a restored manual pick as suggested", () => {
    const fresh = { ...base, accountId: 5, suggested: true } as ReviewRow
    const prev = { ...base, accountId: 9, suggested: false } as ReviewRow
    const [out] = mergeDraftSelections([fresh], [prev])
    expect(out.accountId).toBe(9)
    expect(out.suggested).toBe(false)
  })

  it("keeps the flag on an untouched suggested row", () => {
    const fresh = { ...base, accountId: 5, suggested: true } as ReviewRow
    const prev = { ...base, accountId: 5, suggested: true } as ReviewRow
    expect(mergeDraftSelections([fresh], [prev])[0].suggested).toBe(true)
  })
})
