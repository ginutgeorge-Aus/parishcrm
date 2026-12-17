"use client"

import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { archivePerson } from "@/lib/actions/person"

export function DeletePersonButton({
  personId,
  familyId,
  personName,
}: Readonly<{
  personId: number
  familyId: number
  personName: string
}>) {
  return (
    <DeleteConfirmButton
      onConfirm={() => archivePerson(personId, familyId)}
      title={`Archive ${personName}?`}
      description="This hides the person from lists and the family page. Nothing is deleted."
      triggerVariant="destructive"
      triggerSize="sm"
      triggerLabel="Archive"
      confirmLabel="Archive"
    />
  )
}
