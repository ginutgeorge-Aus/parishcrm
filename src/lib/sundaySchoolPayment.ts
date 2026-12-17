// Client-safe: pure helpers + constants shared by the form, the settings action and the submit action.

/** AppSetting keys for the Sunday School registration fee. Allowlisted in `upsertSetting`. */
export const SUNDAY_SCHOOL_PAYMENT_KEYS = ["sundaySchoolFeePerChild", "sundaySchoolBankBsb", "sundaySchoolBankAccount"] as const

/** Highest per-child fee an admin may set (dollars): bounds a typo like 2500 for 25. */
export const MAX_FEE_PER_CHILD = 1000

export const SUNDAY_SCHOOL_PAYMENT_METHODS = ["CARD", "BANK_TRANSFER"] as const
export type SundaySchoolPaymentMethodValue = (typeof SUNDAY_SCHOOL_PAYMENT_METHODS)[number]

/** Account number text: blank (clears it) or up to 20 digits, spaces and dashes with at least one digit, so nothing odd is shown to parents. */
export const BANK_FIELD_PATTERN = /^(?=.*\d)[0-9 -]{1,20}$|^$/

/** Australian BSB: blank (clears it) or six digits, optionally as NNN-NNN. */
export const BANK_BSB_PATTERN = /^(\d{6}|\d{3}-\d{3})$|^$/

/** Stripe's minimum card charge in cents. It applies to the TOTAL charged, so check {@link registrationFeeCents}, not the per-child fee. */
export const MIN_CARD_TOTAL_CENTS = 50

/** New fees must be at least the card minimum per child, so card works even for a single child. */
export const MIN_FEE_PER_CHILD_CENTS = MIN_CARD_TOTAL_CENTS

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
