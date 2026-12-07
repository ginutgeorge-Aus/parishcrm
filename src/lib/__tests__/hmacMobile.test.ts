/** @jest-environment node */
// AUD-1-12: every format of the same Australian mobile hashes to one blind-index value.
import { hmacMobile } from "@/lib/cryptoCore"

describe("hmacMobile", () => {
  const local = hmacMobile("0412345678")

  it.each(["+61 0412 345 678", "+61412345678", "+61 412 345 678", "(+61) 0412 345 678", "0061412345678", "61412345678", "0412 345 678", " 0412-345-678 "])(
    "folds %j to the local form",
    (v) => {
      expect(hmacMobile(v)).toBe(local)
    },
  )

  it("does not fold other numbers", () => {
    expect(hmacMobile("0412345679")).not.toBe(local)
    expect(hmacMobile("+44 412 345 678")).not.toBe(local)
  })
})
