"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { FormError } from "@/components/shared/FormError"
import { Button } from "@/components/ui/button"
import { previewRollover, rolloverYear, type RolloverPreview } from "@/lib/actions/sundaySchool"

/**
 * One-time "roll over to next year": a read-only preview (what would be created and how many children
 * move or stay unplaced; nothing is written), then confirm, call rolloverYear, and switch the list to
 * the new year. The summary rides along as `?rolled=` because this button is gone after the refresh,
 * and may not render on the new year's page.
 */
export function RolloverButton({ fromYear, classCount }: Readonly<{ fromYear: number; classCount: number }>) {
  const router = useRouter()
  const toYear = fromYear + 1
  const [preview, setPreview] = useState<RolloverPreview | null>(null)
  const [error, setError] = useState<string | undefined>()
  const [pending, start] = useTransition()

  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex flex-wrap items-start gap-3">
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          className="min-h-11 sm:min-h-0"
          onClick={() => start(async () => {
            try {
              const r = await previewRollover(fromYear)
              if ("error" in r) { setError(r.error); setPreview(null) } else { setError(undefined); setPreview(r.preview) }
            } catch {
              setError("Could not load the preview. Please try again.")
              setPreview(null)
            }
          })}
        >
          {pending ? "Loading…" : `Preview roll over to ${toYear}`}
        </Button>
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
          description={`Copy all ${classCount} classes and their teachers into ${toYear}, and move each child up one level at the same location? Children in the top class, or where more than one next-level class exists, stay unenrolled for you to place.`}
          triggerLabel={`Roll over to ${toYear}`}
          triggerVariant="outline"
          triggerClassName="min-h-11 sm:min-h-0"
          confirmLabel="Roll over"
          pendingLabel="Rolling over…"
        />
      </div>
      <FormError error={error} />
      {preview && (
        <div className="w-full max-w-xl space-y-2 rounded-lg border border-border p-3 text-sm" aria-label={`Roll over preview for ${preview.toYear}`}>
          <p className="font-medium text-foreground">Preview only, nothing has been changed.</p>
          {preview.blocked ? (
            <p className="text-destructive">Roll over would be refused: {preview.blocked}</p>
          ) : (
            <>
              <p className="text-muted-foreground">
                Would create {preview.classes.length} classes for {preview.toYear}; move {preview.placed} {preview.placed === 1 ? "child" : "children"} up;
                {" "}{preview.unplaced} would need placing by hand.
              </p>
              <ul className="space-y-1 text-muted-foreground">
                {preview.classes.map((c) => (
                  <li key={`${c.name}\u0000${c.location}`}>
                    {c.name}{c.location ? ` · ${c.location}` : ""} (level {c.level}): {c.teachers} {c.teachers === 1 ? "teacher" : "teachers"} carried over, {c.children} {c.children === 1 ? "child" : "children"} in {fromYear}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}
