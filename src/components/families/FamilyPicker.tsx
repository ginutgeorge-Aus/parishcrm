"use client"

import { useEffect, useId, useMemo, useState } from "react"
import { Check, ChevronsUpDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

/** A family option shown in the picker. */
export type FamilyOption = { id: number; name: string; memberNo?: string | null }

/**
 * Human-readable label for a family option: name plus member number if any.
 * @param f - The family option.
 * @returns e.g. `Smith (M012)` or just `Smith`.
 */
export function familyLabel(f: FamilyOption): string {
  return f.memberNo ? `${f.name} (${f.memberNo})` : f.name
}

/**
 * Pure filter: case-insensitive substring match on name or member number.
 * @param families - All options.
 * @param query - Raw search text (trimmed internally).
 * @returns The matching options, original order preserved.
 */
export function filterFamilies(families: FamilyOption[], query: string): FamilyOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return families
  return families.filter((f) =>
    f.name.toLowerCase().includes(q) ||
    (f.memberNo ?? "").toLowerCase().includes(q) ||
    familyLabel(f).trim().toLowerCase() === q,
  )
}

type Props = Readonly<{
  families: FamilyOption[]
  /** Currently selected family id, or null for none. */
  value: number | null
  onChange: (id: number) => void
  /** Id for the trigger button so an external `<Label htmlFor>` works. */
  id?: string
  placeholder?: string
  /** Optional form field name; renders a hidden input carrying the id. */
  name?: string
  /** Family ids that cannot be chosen (e.g. the other side of a merge). */
  disabledIds?: number[]
  /** Disable the trigger (e.g. while a dependent request is pending). */
  disabled?: boolean
}>

/**
 * Searchable family combobox shared by the merge, new-person and welcome-letter
 * screens. Replaces a plain dropdown that is unusable with many families.
 * @param props - See {@link Props}.
 * @returns The picker element.
 */
export function FamilyPicker({
  families,
  value,
  onChange,
  id,
  placeholder = "Select a family…",
  name,
  disabledIds = [],
  disabled: triggerDisabled = false,
}: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const listId = useId()
  const selected = families.find((f) => f.id === value) ?? null
  const matches = useMemo(() => filterFamilies(families, query), [families, query])
  const [active, setActive] = useState(0)
  const optionId = (fid: number) => `${listId}-opt-${fid}`
  const enabled = matches.filter((f) => !disabledIds.includes(f.id))
  const activeOption = enabled[Math.min(active, Math.max(enabled.length - 1, 0))]

  const activeId = activeOption?.id
  useEffect(() => {
    if (open && activeId !== undefined) {
      document.getElementById(`${listId}-opt-${activeId}`)?.scrollIntoView?.({ block: "nearest" })
    }
  }, [open, activeId, listId])

  /**
   * Arrow keys move the highlighted option, Enter picks it.
   * @param e - Keydown event from the search field.
   */
  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      if (enabled.length === 0) return
      const delta = e.key === "ArrowDown" ? 1 : -1
      setActive((i) => (Math.min(i, enabled.length - 1) + delta + enabled.length) % enabled.length)
    } else if (e.key === "Enter" && activeOption && !e.nativeEvent.isComposing) {
      e.preventDefault()
      pick(activeOption)
    }
  }

  /**
   * Choose a family and close the popover.
   * @param f - The chosen option.
   */
  const pick = (f: FamilyOption) => {
    onChange(f.id)
    setOpen(false)
    setQuery("")
    setActive(0)
  }

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQuery("") }}>
      {name && <input type="hidden" name={name} value={value ?? ""} />}
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          disabled={triggerDisabled}
          className="w-full justify-between font-normal"
        >
          <span className={cn("truncate", !selected && "text-muted-foreground")}>
            {selected ? familyLabel(selected) : placeholder}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 opacity-50" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) p-2">
        <Input
          autoFocus
          aria-label="Search families"
          placeholder="Search by name or member no…"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0) }}
          onKeyDown={onSearchKeyDown}
          aria-controls={listId}
          aria-activedescendant={activeOption ? optionId(activeOption.id) : undefined}
        />
        <ul id={listId} role="listbox" className="max-h-60 overflow-y-auto">
          {matches.length === 0 && (
            <li className="px-2 py-4 text-center text-sm text-muted-foreground">No families match.</li>
          )}
          {matches.map((f) => {
            const disabled = disabledIds.includes(f.id)
            return (
              <li key={f.id} role="presentation">
                <button
                  type="button"
                  id={optionId(f.id)}
                  role="option"
                  aria-selected={f.id === value}
                  data-active={f.id === activeOption?.id || undefined}
                  disabled={disabled}
                  onClick={() => pick(f)}
                  className="flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted data-[active=true]:bg-muted disabled:pointer-events-none disabled:opacity-50"
                >
                  <Check className={cn("size-4 shrink-0", f.id === value ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="truncate">{familyLabel(f)}</span>
                </button>
              </li>
            )
          })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
