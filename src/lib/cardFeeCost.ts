/** Stripe's published AU domestic card cost: 1.7% + $0.30. A surcharge above this needs explicit confirmation (AUD-4-18). */
export const CARD_FEE_COST = { percent: 1.7, fixed: 0.3 } as const

/**
 * Whether a card-fee setting value exceeds the documented cost of acceptance.
 * Compared unrounded: "1.70" and the 1.7 constant parse to the same double, and 1.704 must count as over.
 * @param key setting key (`cardFeePercent` or `cardFeeFixed`)
 * @param n already-validated numeric value
 * @returns true when the value is above the cost for that key; false for any other key
 */
export function exceedsCardFeeCost(key: string, n: number): boolean {
  const cost = key === "cardFeePercent" ? CARD_FEE_COST.percent : key === "cardFeeFixed" ? CARD_FEE_COST.fixed : null
  return cost !== null && n > cost
}
