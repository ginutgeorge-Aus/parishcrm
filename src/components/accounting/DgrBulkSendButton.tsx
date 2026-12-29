"use client"

import { useRef, useState } from "react"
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
  // Continuation cursor from the previous run, so a repeat run moves past failed receipts already retried.
  const cursor = useRef<number | undefined>(undefined)

  // Keeps the dialog mounted while a run's result is shown, even when unsentCount drops to zero.
  const [retained, setRetained] = useState(false)

  /** Runs the bulk send; an error keeps the dialog open so the failed receipt numbers stay visible. */
  async function handleSend(): Promise<{ error?: string } | void> {
    setRetained(true)
    const res = await sendDgrReceiptsForYear(fyEndYear, cursor.current)
    if (res.nextFailedAfterSeq !== undefined) cursor.current = res.nextFailedAfterSeq
    if ("error" in res) return { error: res.error }
    // Success closes the dialog without onClose, so stop retaining here.
    setRetained(false)
  }

  if (unsentCount === 0 && !retained) return null

  return (
    <DeleteConfirmButton
      onConfirm={handleSend}
      title={`Send all unsent receipts for ${fyText}?`}
      description={`Email ${unsentCount > DGR_BULK_SEND_CAP ? `the first ${DGR_BULK_SEND_CAP} of ${unsentCount}` : unsentCount} unsent receipt${unsentCount === 1 ? "" : "s"} for ${fyText} (drafts first, then failed ones) to the email address saved on each one. Each sent receipt is permanently frozen and can no longer be edited or deleted. Check the drafts and donor emails first.`}
      triggerLabel={`Send all unsent (${unsentCount})`}
      triggerVariant="outline"
      triggerSize="default"
      triggerClassName=""
      confirmLabel="Send all"
      pendingLabel="Sending…"
      onClose={() => setRetained(false)}
    />
  )
}
