import type { Metadata } from "next"
import { fmtAUD, centsToNumber } from "@/lib/formatting"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { hasBankDetails } from "@/lib/eventPaymentRule"

export const metadata: Metadata = {
  title: "Sunday School registration received",
  robots: { index: false },
}

type Props = { searchParams: Promise<{ method?: string; ref?: string; amt?: string; paid?: string }> }

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

/**
 * Thank-you page. Shows bank-transfer details (reference and amount from the query) after a bank-transfer submit, and a
 * "payment not completed" notice when the parent backed out of the card page. The query only chooses what to show:
 * the bank details come from settings, and the reference/amount are validated before display.
 */
export default async function SundaySchoolFormSuccessPage({ searchParams }: Readonly<Props>) {
  const q = await searchParams
  const ref = /^SS-\d{1,9}$/.test(first(q.ref) ?? "") ? first(q.ref) : undefined
  const amtRaw = first(q.amt) ?? ""
  const amountCents = /^\d{1,9}$/.test(amtRaw) ? Number(amtRaw) : undefined
  // Bank details only for a real bank-transfer submit: a card registration that was cancelled stays a card registration, which staff cannot reconcile against a transfer.
  const showBank = first(q.method) === "bank" && ref !== undefined
  const cancelled = first(q.paid) === "0"
  const paid = first(q.paid) === "1"
  const pay = showBank ? await readSundaySchoolPaymentSettings() : null
  const bankOk = pay ? hasBankDetails(pay.bankBsb, pay.bankAccount) : false

  return (
    <div className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-2xl font-bold text-foreground">Thank you</h1>
      <p className="mt-4 text-muted-foreground">
        Your Sunday School registration has been received. The Sunday School team will review it and be in touch.
        {paid ? " Your card payment is being confirmed." : ""}
      </p>
      {cancelled && (
        <p role="status" className="mt-4 text-sm text-foreground">
          Your card payment was not completed, so the fee is still unpaid. The Sunday School team will contact you about paying it.
        </p>
      )}
      {showBank && (
        <div className="mt-6 rounded-xl border border-border bg-muted p-5 text-left text-sm" data-testid="bank-details">
          <h2 className="font-semibold text-foreground">Pay by bank transfer</h2>
          {bankOk ? (
            <dl className="mt-2 space-y-1">
              <div><dt className="inline text-muted-foreground">BSB: </dt><dd className="inline font-medium">{pay?.bankBsb}</dd></div>
              <div><dt className="inline text-muted-foreground">Account number: </dt><dd className="inline font-medium">{pay?.bankAccount}</dd></div>
              {amountCents !== undefined && amountCents > 0 && (
                <div><dt className="inline text-muted-foreground">Amount: </dt><dd className="inline font-medium">{fmtAUD(centsToNumber(amountCents))}</dd></div>
              )}
              <div><dt className="inline text-muted-foreground">Reference: </dt><dd className="inline font-medium">{ref}</dd></div>
            </dl>
          ) : (
            <p className="mt-2">The church office will send you payment details. Your reference is <span className="font-medium">{ref}</span>.</p>
          )}
        </div>
      )}
      {!showBank && !paid && <p className="mt-4 text-muted-foreground">There is nothing further you need to do.</p>}
    </div>
  )
}
