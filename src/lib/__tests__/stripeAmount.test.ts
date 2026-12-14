import { sessionChargeMatches, STRIPE_CURRENCY, toStripeAmount, roundCentsForCurrency, cardOnlyWhenSurcharged, CurrencyPrecisionError } from "@/lib/stripeAmount"

describe("toStripeAmount", () => {
  it("passes two-decimal currencies through as cents", () => {
    expect(toStripeAmount(12345, "AUD")).toBe(12345)
    expect(toStripeAmount(12345, "USD")).toBe(12345)
  })
  it("divides zero-decimal currencies down to whole units", () => {
    expect(toStripeAmount(100000, "JPY")).toBe(1000)
    expect(toStripeAmount(500000, "KRW")).toBe(5000)
  })
  it("throws on a fractional amount in a zero-decimal currency", () => {
    expect(() => toStripeAmount(100050, "JPY")).toThrow(CurrencyPrecisionError)
  })
  it("passes ISK/UGX through as two-decimal but rejects non-whole amounts", () => {
    expect(toStripeAmount(150000, "ISK")).toBe(150000)
    expect(toStripeAmount(500000, "UGX")).toBe(500000)
    expect(() => toStripeAmount(150050, "ISK")).toThrow(CurrencyPrecisionError)
  })
  it("scales three-decimal currencies by 10 (last digit always 0, as Stripe requires)", () => {
    expect(toStripeAmount(12345, "KWD")).toBe(123450)
  })
})

describe("roundCentsForCurrency", () => {
  it("leaves two-decimal cents unchanged", () => {
    expect(roundCentsForCurrency(137, "AUD")).toBe(137)
  })
  it("rounds to a whole unit for zero-decimal currencies", () => {
    expect(roundCentsForCurrency(1749, "JPY")).toBe(1700)
    expect(roundCentsForCurrency(1750, "JPY")).toBe(1800)
    expect(roundCentsForCurrency(1749, "ISK")).toBe(1700)
  })
})

describe("cardOnlyWhenSurcharged", () => {
  it("restricts to card when a surcharge applies", () => {
    expect(cardOnlyWhenSurcharged(117)).toEqual({ allowed_payment_method_types: ["card"] })
  })
  it("adds nothing without a surcharge", () => {
    expect(cardOnlyWhenSurcharged(0)).toEqual({})
  })
})

describe("sessionChargeMatches (#69)", () => {
  it("matches the amount in the app currency (case-insensitive)", () => {
    expect(sessionChargeMatches({ amount_total: 2000, currency: STRIPE_CURRENCY }, 2000)).toBe(true)
    expect(sessionChargeMatches({ amount_total: 2000, currency: STRIPE_CURRENCY.toUpperCase() }, 2000)).toBe(true)
  })
  it("rejects a right amount in another currency", () => {
    const other = STRIPE_CURRENCY === "usd" ? "eur" : "usd"
    expect(sessionChargeMatches({ amount_total: 2000, currency: other }, 2000)).toBe(false)
  })
  it("fails closed when the session carries no currency", () => {
    expect(sessionChargeMatches({ amount_total: 2000 }, 2000)).toBe(false)
    expect(sessionChargeMatches({ amount_total: 2000, currency: null }, 2000)).toBe(false)
  })
  it("rejects a wrong amount", () => {
    expect(sessionChargeMatches({ amount_total: 1999, currency: STRIPE_CURRENCY }, 2000)).toBe(false)
  })
})
