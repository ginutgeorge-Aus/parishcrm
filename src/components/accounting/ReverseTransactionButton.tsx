"use client"

import { useRouter } from "next/navigation"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { reverseTransaction } from "@/lib/actions/transaction"

/** New-transaction form pre-filled from the reversed row. Nothing is saved until the user submits it. */
export function reenterHref(id: number): string {
  return `/accounting/transactions/new?from=${id}`
}

/**
 * Reverse-entry trigger for a ledger row. Posts an offsetting negative entry dated today instead of deleting,
 * so the original stays on record (entries inside the retention window cannot be deleted).
 */
export function ReverseTransactionButton({ id, locked = false }: Readonly<{ id: number; locked?: boolean }>) {
  const router = useRouter()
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
      secondaryLabel="Reverse and re-enter"
      secondaryPendingLabel="Reversing…"
      onSecondarySuccess={() => router.push(reenterHref(id))}
      disabled={locked}
      disabledReason="Period locked"
    />
  )
}
