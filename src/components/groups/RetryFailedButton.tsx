"use client"

import { useState, useTransition } from "react"
import { Button } from "@/components/ui/button"
import type { ActionResultWithSuccess } from "@/lib/actions/types"

/**
 * "Retry failed" control for one group message. Re-queues only recipients whose send
 * failed cleanly (never "Unconfirmed" ones, which may already have been delivered).
 * @param action server action bound to the group and message ids
 * @param failedCount how many recipients are currently FAILED
 */
export function RetryFailedButton({ action, failedCount }: Readonly<{ action: () => Promise<ActionResultWithSuccess>; failedCount: number }>) {
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ActionResultWithSuccess>()
  return (
    <div className="mt-3 space-y-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() => startTransition(async () => setResult(await action()))}
      >
        {pending ? "Retrying…" : `Retry ${failedCount} failed ${failedCount === 1 ? "recipient" : "recipients"}`}
      </Button>
      {result && "error" in result && <p role="alert" className="text-sm text-destructive">{result.error}</p>}
      {result && "success" in result && <p role="status" className="text-sm text-muted-foreground">{result.success}</p>}
    </div>
  )
}
