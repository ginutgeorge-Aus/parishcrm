"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { FamilyPicker, type FamilyPickerOption } from "@/components/shared/FamilyPicker"

/** Family field + Continue button for /people/new. Posts `familyId` to the parent form. */
export function NewPersonFamilyPicker({ families }: Readonly<{ families: FamilyPickerOption[] }>) {
  const [familyId, setFamilyId] = useState("")
  return (
    <>
      <label htmlFor="familyId" className="sr-only">Select a family</label>
      <FamilyPicker id="familyId" name="familyId" families={families} value={familyId} onChange={setFamilyId} />
      <Button type="submit" className="w-full" disabled={!familyId}>Continue</Button>
    </>
  )
}
