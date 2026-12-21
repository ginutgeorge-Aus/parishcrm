"use client"

import { useEffect, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { markSundaySchoolRegistrationPaid } from "@/lib/actions/sundaySchoolRegistration"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { toastResult } from "@/lib/toastResult"
import { useConfirm } from "@/components/shared/useConfirm"
import { fmtAUD, centsToNumber } from "@/lib/formatting"
import { paymentReference } from "@/lib/sundaySchoolPayment"

export type AwaitingRow = { id: number; parentName: string; feeCents: number | null; submitted: string }

/**
 * Approved registrations whose bank-transfer fee has not been marked received. Approval and payment are separate
 * decisions, so an approved request leaves the review queue while its fee may still be outstanding: this is where
 * staff record the transfer when it arrives.
 * @param rows approved, unpaid bank-transfer requests (parent name is the plain review-list name, no contact details)
 */
export function AwaitingBankTransfer({ rows }: Readonly<{ rows: AwaitingRow[] }>) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const { confirm, dialog } = useConfirm()
  const refocus = useRef<HTMLElement | null>(null)
  // The row button is disabled while the action runs and a disabled button cannot take focus, so restore it once pending ends.
  useEffect(() => {
    const el = refocus.current
    if (!pending && el) {
      refocus.current = null
      if (el.isConnected) el.focus()
    }
  }, [pending])
  if (rows.length === 0) return null

  async function markPaid(row: AwaitingRow, opener: HTMLElement) {
    const ok = await confirm({
      title: "Mark this bank transfer as paid?",
      description: `Confirm the ${row.feeCents == null ? "" : fmtAUD(centsToNumber(row.feeCents)) + " "}transfer from ${row.parentName} with reference ${paymentReference(row.id)} has arrived in the bank account.`,
      confirmLabel: "Mark paid",
    })
    if (!ok) {
      // Opened from code, not a Radix trigger: hand focus back to the row button that opened the dialog.
      opener.focus()
      return
    }
    const id = row.id
    // The row stays on a failure; hand focus back to its button (skip if the refresh already removed it).
    const restoreFocus = () => { refocus.current = opener }
    setError(null)
    startTransition(async () => {
      try {
        const res = await markSundaySchoolRegistrationPaid(id)
        if (res && "error" in res) { setError(res.error); restoreFocus() }
        else {
          if (res) toastResult(res)
          router.refresh()
        }
      } catch {
        setError("Something went wrong. Please try again.")
        restoreFocus()
      }
    })
  }

  return (
    <section className="space-y-2 rounded-lg border bg-card p-4" aria-labelledby="awaiting-bank-heading">
      <h3 id="awaiting-bank-heading" className="font-semibold">Approved, awaiting bank transfer</h3>
      {dialog}
      <FormFeedback state={{ error }} />
      <ul className="divide-y rounded-md border">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <span>
              <span className="font-medium">{r.parentName}</span>
              <span className="text-muted-foreground"> · {paymentReference(r.id)} · {r.feeCents == null ? "n/a" : fmtAUD(centsToNumber(r.feeCents))} · submitted {r.submitted}</span>
            </span>
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={(e) => markPaid(r, e.currentTarget)}>Mark paid</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}
