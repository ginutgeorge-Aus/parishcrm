/** @jest-environment node */
import { computePricing, type PricingInput } from "@/lib/registrationFormValidation"
import { computeFamilyWaiver } from "@/lib/eventWaiver"

const base: PricingInput = {
  ticketTypes: [
    { id: 1, name: "Adult", price: 20, capacity: null },
    { id: 2, name: "Child", price: 10, capacity: null },
    { id: 3, name: "Visitor", price: 15, capacity: null, countsTowardWaiver: false },
  ],
  quantities: {},
  tieredPricingEnabled: false,
  familyPricingTiers: [],
  familyWaiverEnabled: false,
  familyWaiverThreshold: 4,
  passCardFee: false,
  method: "card",
  cardFeePct: 0,
  cardFeeFixedCents: 0,
}

describe("computePricing family waiver (matches server computeFamilyWaiver)", () => {
  it("sums ticket prices when the waiver is off", () => {
    expect(computePricing({ ...base, quantities: { 1: 3, 2: 3 } }).totalAmount).toBe(90)
  })

  it("frees the surplus cheapest counted units beyond the threshold", () => {
    // 3 adults + 3 children = 6 counted, threshold 4 -> 2 free, cheapest first (2 children = $20)
    const r = computePricing({ ...base, familyWaiverEnabled: true, quantities: { 1: 3, 2: 3 } })
    expect(r.totalAmount).toBe(70)
  })

  it("never discounts non-counted ticket types", () => {
    const r = computePricing({ ...base, familyWaiverEnabled: true, quantities: { 2: 5, 3: 2 } })
    // 5 counted children, 1 free ($10); visitors stay $30
    expect(r.totalAmount).toBe(5 * 10 - 10 + 30)
  })

  it("agrees with computeFamilyWaiver for the same lines", () => {
    const quantities: Record<number, number> = { 1: 2, 2: 4, 3: 1 }
    const lines = base.ticketTypes.map((t) => ({
      unitPriceCents: Math.round(t.price * 100),
      quantity: quantities[t.id],
      countsTowardWaiver: t.countsTowardWaiver ?? true,
    }))
    const gross = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0)
    const { discountCents } = computeFamilyWaiver(lines, { enabled: true, threshold: 4 })
    expect(computePricing({ ...base, familyWaiverEnabled: true, quantities }).totalAmount).toBe((gross - discountCents) / 100)
  })

  it("previews the card fee on the waived total instead of hiding it", () => {
    const fee = { passCardFee: true, cardFeePct: 1.7, cardFeeFixedCents: 30, quantities: { 1: 3, 2: 3 } }
    const waived = computePricing({ ...base, ...fee, familyWaiverEnabled: true })
    const unwaived = computePricing({ ...base, ...fee })
    expect(waived.showFee).toBe(true)
    // fee is grossed up from the waived $70 net, not the $90 gross
    expect(waived.feeCents).toBeGreaterThan(0)
    expect(waived.feeCents).toBeLessThan(unwaived.feeCents)
  })

  it("lets a $0 waived total suppress the fee", () => {
    const r = computePricing({
      ...base, familyWaiverEnabled: true, familyWaiverThreshold: 0, passCardFee: true,
      cardFeePct: 1.7, cardFeeFixedCents: 30, quantities: { 2: 1 },
    })
    expect(r.totalAmount).toBe(0)
    expect(r.showFee).toBe(false)
  })

  it("ignores the waiver for tiered events (mutually exclusive on the server)", () => {
    const r = computePricing({
      ...base, tieredPricingEnabled: true, familyPricingTiers: [30, 50, 70], familyWaiverEnabled: true, quantities: { 1: 2 },
    })
    expect(r.totalAmount).toBe(50)
  })
})
