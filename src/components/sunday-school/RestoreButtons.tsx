"use client"

import { useRouter } from "next/navigation"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { restoreClass, undoRollover } from "@/lib/actions/sundaySchool"

/** Restore an archived class from the list of archived classes, then refresh. */
export function RestoreClassButton({ classId, name }: Readonly<{ classId: number; name: string }>) {
  const router = useRouter()
  return (
    <DeleteConfirmButton
      onConfirm={async () => {
        const r = await restoreClass(classId)
        if (!r?.error) router.refresh()
        return r
      }}
      title={`Restore ${name}?`}
      description="It returns to the class list with its enrolments and history."
      triggerLabel="Restore"
      triggerVariant="outline"
      triggerClassName="min-h-11 sm:min-h-0"
      confirmLabel="Restore"
      pendingLabel="Restoring…"
    />
  )
}

/** Admin-only undo of a rollover: removes the new year's classes and re-opens the source year. */
export function UndoRolloverButton({ fromYear }: Readonly<{ fromYear: number }>) {
  const router = useRouter()
  return (
    <DeleteConfirmButton
      onConfirm={async () => {
        const r = await undoRollover(fromYear)
        if (r && "success" in r) {
          router.push(`/sunday-school?year=${fromYear}`)
          return
        }
        return r
      }}
      title={`Undo the roll over from ${fromYear}?`}
      description={`This deletes every class in ${fromYear + 1} (with their teachers and enrolments) and re-opens ${fromYear}. It also removes roll marker logins assigned to those classes (assign them again after redoing the roll over). It is refused once ${fromYear + 1} has rolls, exams or messages, or once classes or children were added to it after the roll over.`}
      triggerLabel={`Undo roll over from ${fromYear}`}
      triggerVariant="outline"
      triggerClassName="text-destructive hover:text-destructive min-h-11 sm:min-h-0"
      confirmLabel="Undo roll over"
      pendingLabel="Undoing…"
    />
  )
}
