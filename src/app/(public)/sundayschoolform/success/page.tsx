import type { Metadata } from "next"
import { fmtAUD, centsToNumber } from "@/lib/formatting"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { hasBankDetails } from "@/lib/eventPaymentRule"
import { prisma } from "@/lib/prisma"
import { verifyPayToken } from "@/lib/sundaySchoolPayToken"
import { paymentReference } from "@/lib/sundaySchoolPayment"
import { RetryCardPayment } from "./RetryCardPayment"

export const metadata: Metadata = {
  title: "Sunday School registration received",
  robots: { index: false },
}

type Props = { searchParams: Promise<{ method?: string; t?: string; paid?: string }> }

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

/**
 * Thank-you page. The query carries only `method`/`paid` (what to show) and a signed token `t`. The registration, its
 * fee and its reference are read from the stored row the token names, so nothing amount- or reference-shaped in the
 * URL is trusted. Bank-transfer details show only for a stored bank-transfer registration; a cancelled card payment
 * offers a card retry only (a card registration cannot be reconciled against a transfer).
 */
export default async function SundaySchoolFormSuccessPage({ searchParams }: Readonly<Props>) {
  const q = await searchParams
  const token = first(q.t)
  const regId = verifyPayToken(token)
  // A token was supplied but is not genuine or has expired: say so instead of "nothing further to do".
  const badLink = token !== undefined && regId === null
  const reg = regId === null ? null : await prisma.sundaySchoolRegistration.findUnique({
    where: { id: regId }, select: { id: true, paymentMethod: true, paymentStatus: true, feeCents: true, status: true },
  })
  const ref = reg ? paymentReference(reg.id) : undefined
  const amountCents = reg?.feeCents ?? undefined
  // A rejected registration gets neither a card retry nor bank details: nothing is payable for it any more.
  const open = reg?.status !== "REJECTED"
  const showBank = open && first(q.method) === "bank" && reg?.paymentMethod === "BANK_TRANSFER"
  const cancelled = first(q.paid) === "0"
  const canRetry = open && cancelled && reg?.paymentMethod === "CARD" && reg.paymentStatus === "UNPAID" && typeof token === "string"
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
          Your card payment was not completed, so the fee is still unpaid.{canRetry || !open ? "" : " The Sunday School team will contact you about paying it."}
        </p>
      )}
      {canRetry && <RetryCardPayment token={token} />}
      {showBank && (
        <div className="mt-6 rounded-xl border border-border bg-muted p-5 text-left text-sm" data-testid="bank-details">
          <h2 className="font-semibold text-foreground">Pay by bank transfer</h2>
          {bankOk ? (
            <dl className="mt-2 space-y-1">
              {pay?.bankAccountName && <div><dt className="inline text-muted-foreground">Account name: </dt><dd className="inline font-medium">{pay.bankAccountName}</dd></div>}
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
      {badLink && (
        <p role="status" className="mt-4 text-sm text-foreground">
          This payment link is not valid or has expired. If you still need to pay, please contact the church office.
        </p>
      )}
      {!showBank && !paid && !canRetry && !badLink && <p className="mt-4 text-muted-foreground">There is nothing further you need to do.</p>}
    </div>
  )
}
