"use client"

import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { reverseTransaction } from "@/lib/actions/transaction"

/**
 * Reverse-entry trigger for a ledger row. Posts an offsetting negative entry dated today instead of deleting,
 * so the original stays on record (entries inside the retention window cannot be deleted).
 */
export function ReverseTransactionButton({ id, locked = false }: Readonly<{ id: number; locked?: boolean }>) {
  return (
    <DeleteConfirmButton
      onConfirm={() => reverseTransaction(id)}
      title="Reverse this transaction?"
      description="This keeps the original and posts an offsetting negative entry dated today. Both entries are then locked. Re-enter the correct transaction afterwards."
      triggerVariant="ghost"
      triggerSize="sm"
      triggerLabel="Reverse"
      triggerClassName=""
      confirmLabel="Reverse"
      pendingLabel="Reversing…"
      disabled={locked}
      disabledReason="Period locked"
    />
  )
}
