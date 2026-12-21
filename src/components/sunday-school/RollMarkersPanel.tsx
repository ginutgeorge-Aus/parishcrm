"use client"

import { useState, useTransition } from "react"
import { Button } from "@/components/ui/button"
import { FormFeedback } from "@/components/ui/FormFeedback"
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select"
import { addRollMarker, removeRollMarker } from "@/lib/actions/sundaySchoolAttendance"
import { linkLoginToPerson } from "@/lib/actions/sundaySchoolTeacherLink"

type Login = { id: number; name: string; email: string }
/** An assigned marker; `active` false = the login is no longer a Teacher or Event organiser, so it grants nothing. */
type PersonOption = { id: number; name: string }
/** `linkedPerson`: the marker's current person, offered in its own Select even when it is not in the shared `people` list (untagged, or archived), so the Select is never blank and no other marker can pick it. */
type Marker = Login & { active: boolean; personId: number | null; warning: string | null; linkedPerson?: PersonOption | null }

/**
 * Assign teacher logins (TEACHER, or legacy EVENT_ORGANISER) that may take this
 * class's roll from /my-classes. Manager-only (canManageSundaySchool); rendered inside the class page's card.
 * `readOnly` (a locked year or archived class) lists the assignments without add or person link.
 * `removable` keeps Remove available even when read-only, so a teacher can be taken off a closed
 * class's roster (AUD-5-30); it defaults to `!readOnly`.
 */
export function RollMarkersPanel({
  classId, markers, assignable, people = [], readOnly = false, removable = !readOnly,
}: Readonly<{ classId: number; markers: Marker[]; assignable: Login[]; people?: PersonOption[]; readOnly?: boolean; removable?: boolean }>) {
  const [selected, setSelected] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const options = assignable.filter((a) => !markers.some((m) => m.id === a.id))

  /** Run an assign/unassign action, surfacing any error. */
  function run(fn: () => Promise<{ error: string } | undefined>, failMsg: string, onOk?: () => void) {
    setError(null)
    startTransition(async () => {
      try {
        const res = await fn()
        if (res && "error" in res) setError(res.error)
        else onOk?.()
      } catch {
        setError(failMsg)
      }
    })
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Teacher logins (role <em>Teacher</em> or <em>Event organiser</em>) that can take this class&apos;s roll from their phone.
        Create the login under Users.
      </p>
      {markers.length > 0 ? (
        <ul className="space-y-1">
          {markers.map((m) => (
            <li key={m.id} className="space-y-1 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  {m.name} <span className="text-muted-foreground">({m.email})</span>
                  {!m.active && <span className="ml-2 text-xs text-destructive">inactive: no longer a Teacher or Event organiser</span>}
                </span>
                {removable && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    onClick={() => run(() => removeRollMarker(classId, m.id), "Could not remove. Please try again.")}
                  >
                    Remove
                  </Button>
                )}
              </div>
              {m.warning && <p role="alert" className="text-xs text-warning">Check: {m.warning}</p>}
              {!readOnly && (people.length > 0 || m.linkedPerson) && (m.active || m.personId !== null) && (
                <Select
                  value={m.personId === null ? "none" : String(m.personId)}
                  onValueChange={(v) => run(() => linkLoginToPerson(m.id, v === "none" ? null : Number.parseInt(v, 10)), "Could not link. Please try again.")}
                  disabled={pending}
                >
                  <SelectTrigger className="h-8 w-full min-w-0 sm:w-64" aria-label={`Person record for ${m.name}`}>
                    <SelectValue placeholder="Link to person record…" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Not linked</SelectItem>
                    {(m.linkedPerson && !people.some((p) => p.id === m.linkedPerson?.id) ? [...people, m.linkedPerson] : people)
                      .map((p) => <SelectItem key={p.id} value={String(p.id)}>{p.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No roll markers assigned.</p>
      )}
      {readOnly ? null : options.length > 0 ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Select value={selected} onValueChange={setSelected}>
            <SelectTrigger className="w-full min-w-0 sm:w-64" aria-label="Add a roll marker">
              <SelectValue placeholder="Add a volunteer login…" />
            </SelectTrigger>
            <SelectContent>
              {options.map((o) => (
                <SelectItem key={o.id} value={String(o.id)}>
                  {o.name} ({o.email})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="sm"
            disabled={pending || !selected}
            onClick={() => run(() => addRollMarker(classId, Number.parseInt(selected, 10)), "Could not assign. Please try again.", () => setSelected(""))}
          >
            Add
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">No unassigned Teacher logins. Create one in Users.</p>
      )}
      <FormFeedback state={{ error }} />
    </div>
  )
}
