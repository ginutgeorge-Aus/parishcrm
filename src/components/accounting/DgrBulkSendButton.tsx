"use client"

import { useState } from "react"
import { sendDgrReceiptsForYear } from "@/lib/actions/dgrReceipt"
import { DGR_BULK_SEND_CAP } from "@/lib/dgr"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"

/**
 * Button + confirm dialog that emails every unsent receipt of one financial year.
 *
 * @param fyEndYear Year the financial year ends in.
 * @param fyText Human label of that year, shown in the dialog.
 * @param unsentCount Number of unsent (draft or failed) receipts listed for the year.
 */
export function DgrBulkSendButton({
  fyEndYear,
  fyText,
  unsentCount,
}: Readonly<{ fyEndYear: number; fyText: string; unsentCount: number }>) {
  // Set while a run's dialog is open, so the result (which lists receipts to check) stays visible
  // even when the run leaves no DRAFT or FAILED receipt and unsentCount drops to zero.
  const [shownCount, setShownCount] = useState<number | null>(null)

  /** Runs the bulk send; an error keeps the dialog open so the failed receipt numbers stay visible. */
  async function handleSend(): Promise<{ error?: string } | void> {
    setShownCount(unsentCount)
    const res = await sendDgrReceiptsForYear(fyEndYear)
    if ("error" in res) return { error: res.error }
    // Success closes the dialog without onClose, so release the retained count here.
    setShownCount(null)
  }

  if (unsentCount === 0 && shownCount === null) return null
  const count = shownCount ?? unsentCount

  return (
    <DeleteConfirmButton
      onConfirm={handleSend}
      title={`Send all unsent receipts for ${fyText}?`}
      description={`Email ${count > DGR_BULK_SEND_CAP ? `the first ${DGR_BULK_SEND_CAP} of ${count}` : count} unsent receipt${count === 1 ? "" : "s"} for ${fyText} (drafts first, then failed ones) to the email address saved on each one. Each sent receipt is permanently frozen and can no longer be edited or deleted. Check the drafts and donor emails first.`}
      triggerLabel={`Send all unsent (${count})`}
      triggerVariant="outline"
      triggerSize="default"
      triggerClassName=""
      confirmLabel="Send all"
      pendingLabel="Sending…"
      onClose={() => setShownCount(null)}
    />
  )
}
