"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { recordPayment, deletePayment } from "@/lib/actions/fundraiser"
import { centsToNumber, fmtAUD } from "@/lib/formatting"
import { sydneyTodayYMD } from "@/lib/dates"
import { ALREADY_RECORDED_ERROR } from "@/lib/fundraiserErrors"
import { randomUuid } from "@/lib/randomUuid"
import { NATIVE_SELECT_CLASS } from "./nativeSelect"
// Type-only (erased at build), so the server-only query module never reaches the client bundle.
import type { FundraiserPaymentItem } from "@/lib/fundraiserQueries"

/**
 * Format integer cents as a plain 2-dp decimal string for an input default.
 * @param cents - Non-negative integer cents.
 */
function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2)
}

/**
 * Dialog listing an entry's payments plus a record-payment form. A fresh
 * `submissionKey` is minted each time the dialog opens so a double-submit is
 * idempotent server-side. ONLINE payments cannot be deleted here (refund in Stripe).
 *
 * @param props.entryId - Entry id.
 * @param props.name - Entry display name.
 * @param props.remainingCents - Amount still owed, used as the amount default.
 * @param props.payments - Payments recorded for the entry.
 */
export function PaymentsPanel({
  entryId, name, remainingCents, payments,
}: Readonly<{ entryId: number; name: string; remainingCents: number; payments: FundraiserPaymentItem[] }>) {
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState("")
  const [amount, setAmount] = useState("")
  const [method, setMethod] = useState<"CASH" | "BANK">("CASH")
  const [paidAt, setPaidAt] = useState("")
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const router = useRouter()

  /** Reset the form and mint a new submission key when the dialog opens. */
  function onOpenChange(next: boolean) {
    setOpen(next)
    if (next) {
      setKey(randomUuid())
      setAmount(remainingCents > 0 ? centsToInput(remainingCents) : "")
      setMethod("CASH")
      setPaidAt(sydneyTodayYMD())
      setNote("")
      setError(null)
      setWarning(null)
    }
  }

  /** Delete a payment; a saved-but-warned result is shown in the panel and the dialog still closes. */
  async function removePayment(id: number) {
    setWarning(null)
    const res = await deletePayment(id)
    if (res && "warning" in res) setWarning(res.warning ?? null)
    return res && "error" in res ? res : undefined
  }

  /** Submit the record-payment form and show any server error (or a generic one if the call throws). */
  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setWarning(null)
    start(async () => {
      let res: Awaited<ReturnType<typeof recordPayment>>
      try {
        res = await recordPayment(entryId, { amount, method, paidAt, note, submissionKey: key })
      } catch {
        setError("Could not record the payment. Please try again.")
        return
      }
      if (res && "error" in res) {
        setError(res.error)
        // The key stays (rotating it would double-record); reload so the already-committed row shows.
        if (res.error === ALREADY_RECORDED_ERROR) router.refresh()
      } else {
        if (res && "warning" in res) setWarning(res.warning ?? null)
        // A retried (idempotent) repeat skips the server revalidate, so reload to show the committed row.
        router.refresh()
        setKey(randomUuid())
        setAmount("")
        setNote("")
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant="outline" size="xs" aria-label={`Payments for ${name}`}>Payments</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Payments: {name}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">Remaining: {fmtAUD(centsToNumber(remainingCents))}</p>
        {warning && <p role="status" className="text-sm text-muted-foreground">{warning}</p>}
        <ul className="divide-y rounded-md border text-sm">
          {payments.length === 0 && <li className="p-3 text-muted-foreground">No payments yet.</li>}
          {payments.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 p-3">
              <div>
                <div className="tabular font-medium">{fmtAUD(centsToNumber(p.amountCents))}</div>
                <div className="text-xs text-muted-foreground">
                  {p.method} · {p.paidAt}{p.note ? ` · ${p.note}` : ""}
                </div>
              </div>
              {p.method === "ONLINE" ? (
                <span className="text-xs text-muted-foreground">Refund in Stripe</span>
              ) : (
                <DeleteConfirmButton
                  onConfirm={() => removePayment(p.id)}
                  disabled={pending}
                  title="Delete this payment?"
                  description={`Delete the ${fmtAUD(centsToNumber(p.amountCents))} ${p.method} payment dated ${p.paidAt}? This cannot be undone.`}
                  triggerSize="xs"
                  triggerClassName=""
                  triggerLabel={<>Delete<span className="sr-only"> payment of {fmtAUD(centsToNumber(p.amountCents))}</span></>}
                  pendingLabel="Deleting…"
                />
              )}
            </li>
          ))}
        </ul>
        <form onSubmit={submit} className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor={`amt-${entryId}`}>Amount</Label>
              <Input id={`amt-${entryId}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`mth-${entryId}`}>Method</Label>
              <select
                id={`mth-${entryId}`}
                className={`${NATIVE_SELECT_CLASS} w-full`}
                value={method}
                onChange={(e) => setMethod(e.target.value as "CASH" | "BANK")}
              >
                <option value="CASH">Cash</option>
                <option value="BANK">Bank</option>
              </select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`dt-${entryId}`}>Date</Label>
            <Input id={`dt-${entryId}`} type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} required />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`nt-${entryId}`}>Note</Label>
            <Input id={`nt-${entryId}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </div>
          <FormFeedback state={{ error }} />
          <Button type="submit" disabled={pending}>{pending ? "Saving..." : "Record payment"}</Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}
