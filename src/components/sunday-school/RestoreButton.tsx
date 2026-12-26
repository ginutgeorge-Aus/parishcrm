"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { FormError } from "@/components/shared/FormError"
import { restoreClass } from "@/lib/actions/sundaySchool"
import { restoreExam } from "@/lib/actions/sundaySchoolExam"

/**
 * Restore an archived class or exam. Non-destructive, so no confirm dialog: calls the restore action, refreshes
 * the page on success and shows the refusal (locked year, duplicate exam) inline on failure.
 */
export function RestoreButton({ kind, id }: Readonly<{ kind: "class" | "exam"; id: number }>) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | undefined>()
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        type="button"
        variant="outline"
        disabled={pending}
        className="min-h-11 sm:min-h-0"
        onClick={() => start(async () => {
          try {
            const r = kind === "class" ? await restoreClass(id) : await restoreExam(id)
            if (r && "error" in r && r.error) setError(r.error)
            else { setError(undefined); router.refresh() }
          } catch {
            setError("Could not restore. Please try again.")
          }
        })}
      >
        {pending ? "Restoring…" : "Restore"}
      </Button>
      <FormError error={error} />
    </span>
  )
}
