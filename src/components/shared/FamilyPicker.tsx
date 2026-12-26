"use client"

import { useState } from "react"
import { Check, ChevronsUpDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { cn } from "@/lib/utils"

export type FamilyPickerOption = { id: number; name: string; memberNo?: string | null }

/**
 * Searchable family picker (Popover + Command). Filters by family name and
 * member number. `value` is the family id as a string ("" = none). When `name`
 * is set it renders a hidden input so a plain <form> still posts the id.
 * `id` goes on the trigger button so a <Label htmlFor> keeps working.
 */
export function FamilyPicker({
  families,
  value,
  onChange,
  name,
  id,
  disabled,
  placeholder = "Select a family…",
  "aria-label": ariaLabel,
}: Readonly<{
  families: FamilyPickerOption[]
  value: string
  onChange: (value: string) => void
  name?: string
  id?: string
  disabled?: boolean
  placeholder?: string
  "aria-label"?: string
}>) {
  const [open, setOpen] = useState(false)
  const selected = families.find((f) => String(f.id) === value)
  const label = (f: FamilyPickerOption) => (f.memberNo ? `${f.name} (${f.memberNo})` : f.name)

  return (
    <>
      {name && <input type="hidden" name={name} value={value} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            id={id}
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-label={ariaLabel}
            disabled={disabled}
            className="min-h-11 w-full justify-between font-normal"
          >
            <span className={cn("truncate", !selected && "text-muted-foreground")}>
              {selected ? label(selected) : placeholder}
            </span>
            <ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-64 p-0" align="start">
          <Command>
            <CommandInput placeholder="Search by name or member no…" />
            <CommandList>
              <CommandEmpty>No family found.</CommandEmpty>
              <CommandGroup>
                {families.map((f) => (
                  <CommandItem
                    key={f.id}
                    value={`${f.name} ${f.memberNo ?? ""}\u0000${f.id}`}
                    onSelect={() => {
                      onChange(String(f.id))
                      setOpen(false)
                    }}
                  >
                    <Check
                      className={cn("mr-2 size-4", String(f.id) === value ? "opacity-100" : "opacity-0")}
                      aria-hidden="true"
                    />
                    {label(f)}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </>
  )
}
