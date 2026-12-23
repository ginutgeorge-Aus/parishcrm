"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { previewMerge, mergeFamilies, MergePreview } from "@/lib/actions/family"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

type Family = { id: number; name: string; memberNo: string | null }

export function MergeClient({ families }: Readonly<{ families: Family[] }>) {
  const [sourceId, setSourceId] = useState<string>("")
  const [targetId, setTargetId] = useState<string>("")
  const [preview, setPreview] = useState<MergePreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // Opt-in: demote the source's head(s) so the merged family keeps a single head.
  const [demoteHeads, setDemoteHeads] = useState(false)
  // Set after a merge that kept some fundraiser entries as separate rows, so
  // the admin sees that before leaving the page.
  const [keptSeparate, setKeptSeparate] = useState<number | null>(null)
  const router = useRouter()

  function handlePreview() {
    setError(null)
    const src = Number.parseInt(sourceId, 10)
    const tgt = Number.parseInt(targetId, 10)
    if (!src || !tgt) { setError("Select both families."); return }
    startTransition(async () => {
      const result = await previewMerge(src, tgt)
      if ("error" in result) { setError(result.error); return }
      setDemoteHeads(false)
      setPreview(result)
    })
  }

  /**
   * Run the merge. On success go back to the families list, unless some
   * fundraiser entries were kept as separate rows: then show that first.
   */
  function handleConfirm() {
    if (!preview) return
    startTransition(async () => {
      const result = await mergeFamilies(preview.source.id, preview.target.id, demoteHeads)
      if (result?.error) { setError(result.error); return }
      if (result?.conflicts) {
        setError(`Conflicts: ${result.conflicts.join(", ")}. Resolve manually first.`)
        return
      }
      const unlinked = result?.fundraiser?.unlinked ?? 0
      if (unlinked > 0) { setKeptSeparate(unlinked); return }
      router.push("/families")
    })
  }

  if (keptSeparate !== null) {
    return (
      <div className="space-y-4 max-w-lg" role="status">
        <h3 className="font-semibold text-foreground">Merge complete</h3>
        <p className="text-sm text-muted-foreground">
          {keptSeparate} fundraiser {keptSeparate === 1 ? "entry was" : "entries were"} kept as {keptSeparate === 1 ? "a separate row" : "separate rows"} under
          the merged family&apos;s name, because {keptSeparate === 1 ? "it" : "they"} could not be combined with the surviving family&apos;s entry (different price or delivery choice, or the combined
          amount or quantity would exceed the per-entry limit). Review {keptSeparate === 1 ? "it" : "them"} on
          the event&apos;s fundraiser page.
        </p>
        <Button onClick={() => router.push("/families")}>Back to families</Button>
      </div>
    )
  }

  if (preview) {
    return (
      <div className="space-y-6 max-w-lg">
        <div>
          <h3 className="font-semibold text-foreground">Confirm merge</h3>
          <p className="text-sm text-muted-foreground mt-1">
            Merging <strong>{preview.source.name}</strong> into <strong>{preview.target.name}</strong>. This cannot be undone.
          </p>
        </div>
        <ul className="text-sm space-y-1 text-muted-foreground">
          <li>{preview.peopleCount} people will be reassigned</li>
          <li>{preview.transactionCount} transactions will be reassigned</li>
          {preview.fundraiserEntryCount > 0 && (
            <li>{preview.fundraiserEntryCount} fundraiser entries will be reassigned (combined with the kept family&apos;s entry for the same fundraiser where possible; some may remain unlinked)</li>
          )}
          {preview.fundraiserEntriesKeptSeparate > 0 && (
            <li>{preview.fundraiserEntriesKeptSeparate} of them can&apos;t be combined (different price, or over the per-entry amount or quantity limit) and will stay as separate rows under <strong>{preview.source.name}</strong>&apos;s name</li>
          )}
          <li><strong>{preview.source.name}</strong> will be permanently deleted</li>
        </ul>
        <p className="text-sm text-muted-foreground">Blank details on the kept family are filled from <strong>{preview.source.name}</strong>, and its notes are appended.</p>
        {preview.droppedFields.length > 0 && (
          <div className="rounded-md border border-border bg-muted p-4 text-sm">
            <p className="font-medium">These details on {preview.source.name} will be lost:</p>
            <ul className="mt-1 list-disc pl-4">
              {preview.droppedFields.map((f) => <li key={f}>{f}</li>)}
            </ul>
          </div>
        )}
        {preview.conflicts.length > 0 && (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            <p className="font-medium">Cannot merge — duplicate person names:</p>
            <ul className="mt-1 list-disc pl-4">
              {preview.conflicts.map((name) => <li key={name}>{name}</li>)}
            </ul>
            <p className="mt-2">Rename or delete duplicates in one family before merging.</p>
          </div>
        )}
        {preview.duplicateHeads.length > 0 && (
          <div className="rounded-md border border-border bg-muted p-4 text-sm">
            <p className="font-medium">The merged family would have two heads.</p>
            <label className="mt-2 flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={demoteHeads}
                onChange={(e) => setDemoteHeads(e.target.checked)}
              />
              <span>Change {preview.duplicateHeads.join(", ")} from Head to Other when merging</span>
            </label>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex gap-3">
          <Button variant="destructive" onClick={handleConfirm} disabled={isPending || preview.conflicts.length > 0}>
            {isPending ? "Merging…" : "Confirm merge"}
          </Button>
          <Button variant="outline" onClick={() => { setPreview(null); setError(null) }} disabled={isPending}>
            Cancel
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6 max-w-lg">
      <p className="text-sm text-muted-foreground">
        Select the duplicate family to remove and the family to keep. All people and transactions from the duplicate will be moved to the family you keep, then the duplicate is deleted.
      </p>
      <div className="space-y-4">
        <div className="space-y-1">
          <Label htmlFor="source">Family to remove (the duplicate)</Label>
          <Select value={sourceId} onValueChange={setSourceId}>
            <SelectTrigger id="source" className="w-full">
              <SelectValue placeholder="Select family…" />
            </SelectTrigger>
            <SelectContent>
              {families.map((f) => (
                <SelectItem key={f.id} value={String(f.id)}>{f.name}{f.memberNo ? ` (${f.memberNo})` : ""}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="target">Family to keep</Label>
          <Select value={targetId} onValueChange={setTargetId}>
            <SelectTrigger id="target" className="w-full">
              <SelectValue placeholder="Select family…" />
            </SelectTrigger>
            <SelectContent>
              {families.map((f) => (
                <SelectItem key={f.id} value={String(f.id)}>{f.name}{f.memberNo ? ` (${f.memberNo})` : ""}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {sourceId && targetId && sourceId === targetId && (
        <p role="alert" className="text-sm text-warning">The family to remove and the family to keep must be different.</p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button onClick={handlePreview} disabled={isPending || !sourceId || !targetId || sourceId === targetId}>
        {isPending ? "Loading…" : "Preview merge"}
      </Button>
    </div>
  )
}
