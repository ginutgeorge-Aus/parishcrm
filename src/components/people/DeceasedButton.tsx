"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { FormError } from "@/components/shared/FormError"
import { setPersonDeceased } from "@/lib/actions/person"

/**
 * Toggle a person's deceased flag (#3475). The person stays on the family and in all records; only
 * birthday and anniversary emails stop. Reversible, so no confirm dialog; a refusal shows inline.
 * @param props person id, family id (IDOR guard) and the current flag
 */
export function DeceasedButton({ personId, familyId, deceased }: Readonly<{ personId: number; familyId: number; deceased: boolean }>) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | undefined>()
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() => start(async () => {
          try {
            const r = await setPersonDeceased(personId, familyId, !deceased)
            if (r?.error) setError(r.error)
            else { setError(undefined); router.refresh() }
          } catch {
            setError("Could not update. Please try again.")
          }
        })}
      >
        {deceased ? "Clear deceased" : "Mark deceased"}
      </Button>
      <FormError error={error} />
    </span>
  )
}
