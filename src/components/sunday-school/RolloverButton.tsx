"use client"

import { useRouter } from "next/navigation"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { rolloverYear } from "@/lib/actions/sundaySchool"
import type { RolloverPreview } from "@/lib/sundaySchoolRolloverPreview"

/**
 * "1 class", "2 classes".
 * @param n how many
 * @param one singular noun
 * @param many plural noun
 */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * One-time "roll over to next year": confirm (the dialog previews the counts), call rolloverYear,
 * then switch the list to the new year. The summary rides along as `?rolled=` because this
 * button is gone after the refresh, and may not render on the new year's page.
 */
export function RolloverButton({ fromYear, preview }: Readonly<{ fromYear: number; preview: RolloverPreview }>) {
  const router = useRouter()
  const toYear = fromYear + 1

  return (
    <DeleteConfirmButton
      onConfirm={async () => {
        const r = await rolloverYear(fromYear)
        if (r && "success" in r) {
          router.push(`/sunday-school?year=${toYear}&rolled=${encodeURIComponent(r.success)}`)
          return
        }
        return r
      }}
      title={`Roll over to ${toYear}?`}
      description={`Preview: copy ${count(preview.classes, "class", "classes")} and ${count(preview.teachers, "teacher assignment", "teacher assignments")} into ${toYear}, move ${count(preview.moved, "child", "children")} up one level at the same location, and leave ${count(preview.needPlacing, "child", "children")} for you to place by hand (top class, or more than one next-level class). ${fromYear} is then locked. An admin can undo this until ${toYear} has rolls, exams or messages, or has had classes or enrolments added to it since.`}
      triggerLabel={`Roll over to ${toYear}`}
      triggerVariant="outline"
      triggerClassName="min-h-11 sm:min-h-0"
      confirmLabel="Roll over"
      pendingLabel="Rolling over…"
    />
  )
}
