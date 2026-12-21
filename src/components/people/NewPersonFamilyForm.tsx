"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { FamilyPicker, type FamilyOption } from "@/components/families/FamilyPicker"

/**
 * First step of "Add new person": pick the family, then continue to that
 * family's add-member form. Continue stays disabled until a family is chosen.
 * @param props.families - Active families to choose from.
 * @param props.action - Server action that reads `familyId` and redirects.
 * @returns The form element.
 */
export function NewPersonFamilyForm({
  families,
  action,
}: Readonly<{ families: FamilyOption[]; action: (formData: FormData) => Promise<void> }>) {
  const [familyId, setFamilyId] = useState<number | null>(null)
  return (
    <form action={action} className="space-y-3">
      <label htmlFor="familyId" className="sr-only">Select a family</label>
      <FamilyPicker id="familyId" name="familyId" families={families} value={familyId} onChange={setFamilyId} />
      <Button type="submit" className="w-full" disabled={familyId == null}>Continue</Button>
    </form>
  )
}
