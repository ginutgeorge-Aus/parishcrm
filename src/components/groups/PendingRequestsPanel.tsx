"use client"

import { useState, useTransition } from "react"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { toastResult } from "@/lib/toastResult"
import { approveGroupMemberRequest, rejectGroupMemberRequest } from "@/lib/actions/group"

export type PendingRequestRow = { id: number; personName: string; familyName: string; requestedBy: string }

/**
 * Staff list of leader add requests, each with Approve / Reject; success raises a toast. Renders nothing when empty.
 * `approveDisabledReason` (feature off or group archived) disables Approve and shows the text; Reject stays enabled.
 */
export function PendingRequestsPanel({ requests, approveDisabledReason }: Readonly<{ requests: PendingRequestRow[]; approveDisabledReason?: string }>) {
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  if (requests.length === 0) return null

  function decide(fn: () => ReturnType<typeof approveGroupMemberRequest>, done: string) {
    setError(null)
    startTransition(async () => {
      try {
        const res = await fn()
        if (res) setError(res.error)
        // The decision actions return undefined on success, so hand the toast the message.
        else toastResult({ success: done })
      } catch {
        setError("Something went wrong. Please try again.")
      }
    })
  }

  return (
    <div className="space-y-2">
      <FormFeedback state={{ error }} />
      {approveDisabledReason && <p id="approve-disabled-reason" className="text-sm text-muted-foreground">{approveDisabledReason}</p>}
      <ul className="divide-y divide-border" aria-label="Pending add requests">
        {requests.map((r) => (
          <li key={r.id} className="flex flex-col gap-2 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0">
              <span className="font-medium text-foreground">{r.personName}</span>{" "}
              <span className="text-muted-foreground">({r.familyName}) · requested by {r.requestedBy}</span>
            </span>
            <span className="flex gap-2">
              <Button size="sm" className="min-h-11 flex-1 sm:min-h-0 sm:flex-none" disabled={pending || !!approveDisabledReason} aria-describedby={approveDisabledReason ? "approve-disabled-reason" : undefined} onClick={() => decide(() => approveGroupMemberRequest(r.id), `Added ${r.personName}.`)}>Approve</Button>
              <Button size="sm" variant="outline" className="min-h-11 flex-1 sm:min-h-0 sm:flex-none" disabled={pending} onClick={() => decide(() => rejectGroupMemberRequest(r.id), `Rejected ${r.personName}.`)}>Reject</Button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
