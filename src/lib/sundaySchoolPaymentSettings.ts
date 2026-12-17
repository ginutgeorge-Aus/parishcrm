import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"
import { parseMoneyInput } from "@/lib/moneyInput"
import { hasBankDetails } from "@/lib/eventPaymentRule"
import { stripeConfigured } from "@/lib/stripe"
import { MAX_FEE_PER_CHILD, SUNDAY_SCHOOL_PAYMENT_KEYS } from "@/lib/sundaySchoolPayment"

// Plain server module (NOT "use server"): a normal function call, not a client-callable RPC.

export type SundaySchoolPaymentSettings = {
  /** Fee per child in cents; 0 = no fee, the payment step is hidden. */
  feePerChildCents: number
  bankBsb: string
  bankAccount: string
  /** Card payment is offered only when Stripe is configured on this server. */
  cardAvailable: boolean
  /** Bank transfer is offered only when both a BSB and an account number are set. */
  bankAvailable: boolean
  /** A fee is set AND at least one way to pay exists. False = the form behaves as before fees existed. */
  paymentRequired: boolean
}

const NO_FEE: SundaySchoolPaymentSettings = {
  feePerChildCents: 0, bankBsb: "", bankAccount: "", cardAvailable: false, bankAvailable: false, paymentRequired: false,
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
 * Read the Sunday School fee settings. Lenient: a DB failure reads as "no fee" (the form then behaves as it did
 * before fees existed) rather than 500ing the public page. The submit action re-reads this server-side, so the
 * client never decides the amount.
 */
export async function readSundaySchoolPaymentSettings(): Promise<SundaySchoolPaymentSettings> {
  try {
    const rows = await prisma.appSetting.findMany({ where: { key: { in: [...SUNDAY_SCHOOL_PAYMENT_KEYS] } } })
    const get = (key: string) => rows.find((r) => r.key === key)?.value.trim() ?? ""
    const bankBsb = get("sundaySchoolBankBsb")
    const bankAccount = get("sundaySchoolBankAccount")
    const feePerChildCents = parseFeePerChildCents(get("sundaySchoolFeePerChild"))
    const cardAvailable = stripeConfigured()
    const bankAvailable = hasBankDetails(bankBsb, bankAccount)
    return {
      feePerChildCents, bankBsb, bankAccount, cardAvailable, bankAvailable,
      paymentRequired: feePerChildCents > 0 && (cardAvailable || bankAvailable),
    }
  } catch (err) {
    logger.error("[sundaySchoolPayment] settings read failed: treating as no fee", {
      error: err instanceof Error ? err.message : String(err),
    })
    return NO_FEE
  }
}
