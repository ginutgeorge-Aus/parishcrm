"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { FamilyPicker, type FamilyOption } from "@/components/families/FamilyPicker"

/**
 * First step of "Add new person": pick the family, then continue to that
 * family's add-member form. Continue is aria-disabled (still focusable, so keyboard
 * users can read why) until a family is chosen.
 * @param props.families - Active families to choose from.
 * @param props.action - Server action that reads `familyId` and redirects.
 * @returns The form element.
 */
export function NewPersonFamilyForm({
  families,
  action,
}: Readonly<{ families: FamilyOption[]; action: (formData: FormData) => Promise<void> }>) {
  const [familyId, setFamilyId] = useState<number | null>(null)
  const blocked = familyId == null
  return (
    <form action={action} className="space-y-3">
      <label htmlFor="familyId" className="sr-only">Select a family</label>
      <FamilyPicker id="familyId" name="familyId" families={families} value={familyId} onChange={setFamilyId} />
      <Button
        type="submit"
        className="w-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
        aria-disabled={blocked}
        aria-describedby={blocked ? "family-continue-hint" : undefined}
        onClick={(e) => {
          if (blocked) e.preventDefault()
        }}
      >
        Continue
      </Button>
      {blocked && (
        <p id="family-continue-hint" className="text-sm text-muted-foreground">
          Choose a family to continue.
        </p>
      )}
    </form>
  )
}
