import { prisma } from "@/lib/prisma"
import { parseMoneyInput } from "@/lib/moneyInput"
import { hasBankDetails } from "@/lib/eventPaymentRule"
import { stripeConfigured } from "@/lib/stripe"
import { MAX_FEE_PER_CHILD, MIN_CARD_TOTAL_CENTS, SUNDAY_SCHOOL_PAYMENT_KEYS } from "@/lib/sundaySchoolPayment"

// Plain server module (NOT "use server"): a normal function call, not a client-callable RPC.

export type SundaySchoolPaymentSettings = {
  /** Fee per child in cents; 0 = no fee, the payment step is hidden. */
  feePerChildCents: number
  bankBsb: string
  bankAccount: string
  /** Optional name on the account, shown to payers when set. */
  bankAccountName: string
  /** Card payment is offered only when Stripe is configured on this server. */
  cardAvailable: boolean
  /** Bank transfer is offered only when both a BSB and an account number are set. */
  bankAvailable: boolean
  /** A fee is set AND at least one way to pay exists. False = the form behaves as before fees existed. */
  paymentRequired: boolean
}

/**
 * Parse the stored fee text (dollars, e.g. "25.00") into cents. Blank, invalid or out-of-range reads as 0 (no fee).
 * @param raw the AppSetting value
 */
export function parseFeePerChildCents(raw: string | undefined): number {
  const parsed = parseMoneyInput(raw ?? "")
  if (!parsed.ok || parsed.cents < 0 || parsed.cents > MAX_FEE_PER_CHILD * 100) return 0
  return parsed.cents
}

/**
 * Read the Sunday School fee settings. THROWS when the read fails: callers must not treat an unreadable setting as
 * "no fee" (the submit would then store a free registration). The submit action stops with a retry message; the public
 * page falls back to a form without the payment step, and the server still decides at submit.
 */
export async function readSundaySchoolPaymentSettings(): Promise<SundaySchoolPaymentSettings> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: [...SUNDAY_SCHOOL_PAYMENT_KEYS] } } })
  const get = (key: string) => rows.find((r) => r.key === key)?.value.trim() ?? ""
  const bankBsb = get("sundaySchoolBankBsb")
  const bankAccount = get("sundaySchoolBankAccount")
  const bankAccountName = get("sundaySchoolBankAccountName")
  const feePerChildCents = parseFeePerChildCents(get("sundaySchoolFeePerChild"))
  // A legacy fee below Stripe's minimum can never be charged by card for one child: card is not offered (the submit also checks the total).
  const stripeOn = stripeConfigured()
  const cardAvailable = stripeOn && feePerChildCents >= MIN_CARD_TOTAL_CENTS
  const bankAvailable = hasBankDetails(bankBsb, bankAccount)
  return {
    feePerChildCents, bankBsb, bankAccount, bankAccountName, cardAvailable, bankAvailable,
    // Keyed on card being configured, not on the fee clearing the minimum: a legacy low fee must block the form, never silently become a free registration.
    paymentRequired: feePerChildCents > 0 && (stripeOn || bankAvailable),
  }
}
