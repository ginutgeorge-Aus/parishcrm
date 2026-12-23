"use client"

import { useRef, useState, useTransition } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { DeleteConfirmButton } from "@/components/shared/DeleteConfirmButton"
import { enrolChildren, searchEnrolCandidates, unenrolChild, type EnrolCandidate } from "@/lib/actions/sundaySchool"

type Enrolled = { id: number; name: string; familyName: string }

/**
 * A class's children: the enrolled list (Remove per child) and an "Add
 * children" picker. Candidates are searched on the server by name or family
 * (never preloaded) and, by default, limited to people whose family role is
 * Child; one already in another class this year is
 * labelled "will move" (enrolChildren moves them). `readOnly` hides every control.
 * `linkPeople` false (HEADMASTER: no people access) shows names as plain text.
 */
export function EnrolPanel({
  classId,
  enrolled,
  readOnly,
  linkPeople = true,
}: Readonly<{ classId: number; enrolled: Enrolled[]; readOnly: boolean; linkPeople?: boolean }>) {
  const [query, setQuery] = useState("")
  const [childrenOnly, setChildrenOnly] = useState(true)
  // Results of the last server search; null until one has run.
  const [results, setResults] = useState<EnrolCandidate[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  // Ticked people are kept whole so a tick survives a later search that no longer lists them.
  const [selected, setSelected] = useState<Map<number, EnrolCandidate>>(new Map())
  const [result, setResult] = useState<{ error?: string; success?: string } | null>(null)
  const [pending, startTransition] = useTransition()
  const [searching, startSearch] = useTransition()
  // Counts searches so only the latest one may set the results.
  const latestSearch = useRef(0)

  /**
   * Ask the server for people matching the query (names only).
   * @param onlyChildren the "Children only" value to search with
   */
  function search(onlyChildren: boolean) {
    setSearchError(null)
    const mine = ++latestSearch.current
    startSearch(async () => {
      try {
        const res = await searchEnrolCandidates(classId, query, onlyChildren)
        // A newer search has started: drop this (stale) answer.
        if (mine !== latestSearch.current) return
        if ("error" in res) {
          // Don't leave the previous query's people selectable under the new error.
          setResults(null)
          setSearchError(res.error)
        } else setResults(res.people)
      } catch {
        if (mine === latestSearch.current) {
          setResults(null)
          setSearchError("Search failed. Please try again.")
        }
      }
    })
  }

  // Ticked people stay listed (first) even when the latest search no longer returns them.
  const found = results ?? []
  const visible = [...[...selected.values()].filter((s) => !found.some((r) => r.id === s.id)), ...found]

  /** Tick or untick one candidate. */
  function toggle(c: EnrolCandidate) {
    setSelected((prev) => {
      const next = new Map(prev)
      if (next.has(c.id)) next.delete(c.id)
      else next.set(c.id, c)
      return next
    })
  }

  /** Enrol every ticked candidate in one action call. */
  function submit() {
    const ids = [...selected.keys()]
    startTransition(async () => {
      try {
        const r = await enrolChildren(classId, ids)
        setResult(r ?? null)
        if (r && "success" in r) {
          // Drop any search still in flight: it was for the query we are about to clear.
          latestSearch.current++
          setSelected(new Map())
          setResults(null)
          setQuery("")
        }
      } catch {
        setResult({ error: "Could not enrol — check your connection and try again" })
      }
    })
  }

  return (
    <div className="space-y-4">
      {enrolled.length === 0 ? (
        <p className="text-sm text-muted-foreground">No children enrolled yet.</p>
      ) : (
        <ul className="divide-y">
          {enrolled.map((p) => (
            <li key={p.id} className="flex min-h-11 items-center justify-between gap-2 py-1">
              <span>
                {linkPeople ? <Link href={`/people/${p.id}`} className="hover:underline">{p.name}</Link> : p.name}
                <span className="text-sm text-muted-foreground"> · {p.familyName}</span>
              </span>
              {!readOnly && (
                <DeleteConfirmButton
                  onConfirm={() => unenrolChild(classId, p.id)}
                  title={`Remove ${p.name} from this class?`}
                  description="They stay in People and can be enrolled again any time."
                  triggerLabel={<>Remove<span className="sr-only"> {p.name}</span></>}
                  triggerClassName="text-destructive hover:text-destructive min-h-11 sm:min-h-0"
                  confirmLabel="Remove"
                  pendingLabel="Removing…"
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {!readOnly && (
        <div className="space-y-3 border-t pt-4">
          <h4 className="text-sm font-semibold text-foreground">Add children</h4>
          <form
            role="search"
            className="flex flex-wrap items-center gap-3"
            onSubmit={(e) => { e.preventDefault(); search(childrenOnly) }}
          >
            <Input
              aria-label="Search people"
              placeholder="Search by name or family"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={100}
              className="max-w-xs"
            />
            <Button type="submit" variant="outline" className="min-h-11 sm:min-h-0" disabled={searching || query.trim().length < 2}>
              {searching ? "Searching…" : "Search"}
            </Button>
            <div className="flex min-h-11 items-center gap-2">
              <input
                id={`children-only-${classId}`}
                type="checkbox"
                checked={childrenOnly}
                onChange={(e) => {
                  setChildrenOnly(e.target.checked)
                  // Whatever is on screen or in flight used the old filter: drop it now (ticks stay), then re-run if there is a query.
                  latestSearch.current++
                  setResults(null)
                  if ((results !== null || searching) && query.trim().length >= 2) search(e.target.checked)
                }}
                className="size-4"
              />
              <Label htmlFor={`children-only-${classId}`}>Children only</Label>
            </div>
          </form>
          <FormFeedback state={{ error: searchError }} />

          <div className="max-h-96 overflow-y-auto rounded-md border">
            {results === null && selected.size === 0 ? (
              <p className="p-3 text-sm text-muted-foreground">Search by name or family (at least 2 letters) to find people to enrol.</p>
            ) : visible.length === 0 ? (
              <p className="p-3 text-sm text-muted-foreground">No matching people.</p>
            ) : (
              <ul className="divide-y">
                {visible.map((c) => {
                  const inputId = `enrol-${classId}-${c.id}`
                  return (
                    <li key={c.id} className="flex min-h-11 items-center gap-3 px-3 py-1">
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={selected.has(c.id)}
                        onChange={() => toggle(c)}
                        className="size-4"
                      />
                      <label htmlFor={inputId} className="flex-1 cursor-pointer text-sm">
                        {c.name} <span className="text-muted-foreground">· {c.familyName}</span>
                      </label>
                      {c.currentClass && (
                        <span className="text-xs text-muted-foreground">in {c.currentClass} — will move</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" onClick={submit} disabled={pending || selected.size === 0} className="min-h-11 sm:min-h-0">
              {pending ? "Enrolling…" : `Enrol ${selected.size}`}
            </Button>
            <FormFeedback state={result} />
          </div>
        </div>
      )}
    </div>
  )
}
