/** @jest-environment node */
// The description segment of an at-rest bankRef is a keyed digest, never the text.
import { parseAnzStatement, contentKeyFromBankRef } from "@/lib/anzParser"
import { createBankRefHasher, dedupForms } from "@/lib/bankRefHash"
import { hasPlaintextDesc, HASHED_DESC_RE } from "@/lib/bankRefMask"

const ACCT = "987654321"
const REF = `ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`
const hasher = () => createBankRefHasher()
const desc = (ref: string) => ref.split("_")[4]

describe("description segment hashing", () => {
  it("replaces the description in the stored ref", () => {
    const out = hasher().stored(REF)
    expect(out).not.toContain("PAYMENTFROMJACK")
    expect(desc(out)).toMatch(HASHED_DESC_RE)
    expect(out.endsWith("_5176894")).toBe(true)
  })

  it("is idempotent", () => {
    const out = hasher().stored(REF)
    expect(hasher().stored(out)).toBe(out)
  })

  it("upgrades an account-only-hashed ref to the same value as a fresh import", () => {
    const accountOnly = hasher().accountStored(REF)
    expect(accountOnly).toContain("PAYMENTFROMJACK")
    expect(hasher().stored(accountOnly)).toBe(hasher().stored(REF))
  })

  it("covers XFER_OUT_ legs, split siblings, QIF and refs with no account", () => {
    const h = hasher()
    expect(h.stored(`XFER_OUT_${REF}`)).toBe(`XFER_OUT_${h.stored(REF)}`)
    expect(h.stored(`${REF}#2`)).toBe(`${h.stored(REF)}#2`)
    expect(h.stored("QIF_PA3_20260905_10.00_EXAMPLESHOP_1")).toMatch(/^QIF_PA3_20260905_10\.00_d[0-9a-f]{16}_1$/)
    expect(h.stored("ANZ__20250623_60.00_PAYMENT_1")).toMatch(/^ANZ__20250623_60\.00_d[0-9a-f]{16}_1$/)
  })

  it("leaves empty descriptions and non-import refs alone", () => {
    const h = hasher()
    expect(h.stored("QIF_PA3_20260905_10.00__1")).toBe("QIF_PA3_20260905_10.00__1")
    for (const ref of ["PC_R_12", "PC_T_9", "FR0001"]) expect(h.stored(ref)).toBe(ref)
  })

  it("cross-format dedup holds: the content key of a stored ref equals the hashed dedupKey", () => {
    for (const r of parseAnzStatement(ANZ_TEXT).rows) {
      expect(contentKeyFromBankRef(hasher().stored(r.bankRef))).toBe(hasher().key(r.dedupKey, ACCT))
    }
  })

  it("dedup forms cover the fully hashed, account-only and legacy refs", () => {
    const h = hasher()
    expect(dedupForms(REF, h.stored(REF), true, h.accountStored(REF))).toEqual([h.stored(REF), h.accountStored(REF), REF])
  })

  it("detects a remaining plaintext description without any key", () => {
    expect(hasPlaintextDesc(REF)).toBe(true)
    expect(hasPlaintextDesc(`XFER_OUT_${REF}`)).toBe(true)
    expect(hasPlaintextDesc(hasher().stored(REF))).toBe(false)
    expect(hasPlaintextDesc("PC_R_12")).toBe(false)
  })
})

const ANZ_TEXT = `
BUSINESS EXTRA STATEMENT
Account Number 9876-54321
20 JUNE 2025 TO 22 JULY 2025

Date Transaction Details Withdrawals ($) Deposits ($) Balance ($)
2025
20 JUN OPENING BALANCE
51,708.94
23 JUN PAYMENT FROM JACK SAMPLE
60.00 51,768.94
TOTALS AT END OF PERIOD
`
