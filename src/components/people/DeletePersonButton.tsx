"use client"

import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { archivePerson, deletePerson } from "@/lib/actions/person"

/**
 * Archive a person (ADMIN). AUD-5-07: the reversible first step; permanent delete lives on the family page.
 * @param props person id, family id (IDOR guard) and display name
 */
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
      description="This hides the person from lists and the member list. Nothing is deleted; an admin can restore them from Archived members on the family page."
      triggerVariant="destructive"
      triggerSize="sm"
      triggerLabel="Archive"
      confirmLabel="Archive"
    />
  )
}

/**
 * Permanently delete an already-archived person (ADMIN), from the family page's Archived members card.
 * @param props person id, family id (IDOR guard) and display name
 */
export function PermanentDeletePersonButton({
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
      onConfirm={() => deletePerson(personId, familyId)}
      title={`Permanently delete ${personName}?`}
      description="This removes the archived person for good. It cannot be undone."
      triggerLabel="Delete permanently"
      triggerClassName="h-11 min-h-11 text-destructive hover:text-destructive"
    />
  )
}
