"use client"

import { useState } from "react"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { deleteReceipt } from "@/lib/actions/pettyCashReceipt"

/**
 * Delete button for a petty-cash receipt. If deleting would leave the float negative the action
 * returns a soft warning (shown in the dialog); the next confirm click resubmits with
 * `confirmNegative` set so the admin can delete anyway.
 */
export function DeleteReceiptButton({ id, locked = false }: Readonly<{ id: number; locked?: boolean }>) {
  const [confirmNegative, setConfirmNegative] = useState(false)
  return (
    <DeleteConfirmButton
      onConfirm={async () => {
        const result = await deleteReceipt(id, confirmNegative)
        setConfirmNegative(result?.negativeBalanceWarning === true)
        return result
      }}
      title="Delete this receipt?"
      description="This permanently removes the receipt and its mirrored ledger entry. This cannot be undone."
      triggerVariant="outline"
      disabled={locked}
      disabledReason="Period locked"
      onClose={() => setConfirmNegative(false)}
    />
  )
}
