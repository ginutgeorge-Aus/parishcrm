// Client-safe: pure helpers + constants shared by the form, the settings action and the submit action.

/** AppSetting keys for the Sunday School registration fee. Allowlisted in `upsertSetting`. */
export const SUNDAY_SCHOOL_PAYMENT_KEYS = ["sundaySchoolFeePerChild", "sundaySchoolBankBsb", "sundaySchoolBankAccount"] as const

/** Highest per-child fee an admin may set (dollars): bounds a typo like 2500 for 25. */
export const MAX_FEE_PER_CHILD = 1000

export const SUNDAY_SCHOOL_PAYMENT_METHODS = ["CARD", "BANK_TRANSFER"] as const
export type SundaySchoolPaymentMethodValue = (typeof SUNDAY_SCHOOL_PAYMENT_METHODS)[number]

/** Bank BSB / account number text: digits, spaces and dashes only, so nothing odd is shown to parents. */
export const BANK_FIELD_PATTERN = /^[0-9 -]{0,20}$/

/**
 * Total fee for a registration: per-child fee times the number of children, in cents.
 * @param perChildCents fee per child in cents (0 = no fee)
 * @param childCount children on the request
 */
export function registrationFeeCents(perChildCents: number, childCount: number): number {
  return perChildCents * childCount
}

/** Bank-transfer reference a parent quotes, e.g. `SS-42`. */
export function paymentReference(registrationId: number): string {
  return `SS-${registrationId}`
}
