"use client"

import { useState, useTransition } from "react"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { approveGroupAddRequest, rejectGroupAddRequest } from "@/lib/actions/groupAddRequest"

type Props = Readonly<{
  requestId: number
  personName: string
  familyName: string
  groupName: string
  requestedByName: string
}>

/** One pending group add request with Approve / Reject. Staff approvals page only. */
export function GroupAddRequestRow({ requestId, personName, familyName, groupName, requestedByName }: Props) {
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function decide(fn: (id: number) => Promise<{ error: string } | { success: string } | undefined>) {
    setError(null)
    startTransition(async () => {
      try {
        const res = await fn(requestId)
        if (res && "error" in res) setError(res.error)
      } catch {
        setError("Something went wrong. Please try again.")
      }
    })
  }

  return (
    <li className="space-y-1 px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <span className="min-w-0 text-sm">
          <span className="font-medium">{personName}</span>{" "}
          <span className="text-muted-foreground">({familyName}) to {groupName} · requested by {requestedByName}</span>
        </span>
        <div className="flex gap-2">
          <Button size="sm" className="min-h-11 flex-1 sm:min-h-0 sm:flex-none" disabled={pending} onClick={() => decide(approveGroupAddRequest)}>
            Approve
          </Button>
          <Button size="sm" variant="outline" className="min-h-11 flex-1 sm:min-h-0 sm:flex-none" disabled={pending} onClick={() => decide(rejectGroupAddRequest)}>
            Reject
          </Button>
        </div>
      </div>
      <FormFeedback state={{ error }} />
    </li>
  )
}
