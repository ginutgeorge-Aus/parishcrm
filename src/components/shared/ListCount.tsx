import { cn } from "@/lib/utils"

/**
 * "n of N" result count shown above a list. Reads "N people" when nothing is
 * filtered out (shown === total), "n of N people" when a filter hides rows.
 * Announced politely so screen readers hear the count change as filters apply.
 *
 * @param shown rows currently visible
 * @param total rows before filtering
 * @param noun singular label, e.g. "person"
 * @param pluralNoun plural label; defaults to `noun` + "s"
 * @param className extra classes merged last
 */
export function ListCount({
  shown,
  total,
  noun,
  pluralNoun,
  className,
}: Readonly<{ shown: number; total: number; noun: string; pluralNoun?: string; className?: string }>) {
  const label = total === 1 ? noun : (pluralNoun ?? `${noun}s`)
  const text = shown === total ? `${total} ${label}` : `${shown} of ${total} ${label}`
  return (
    <p role="status" className={cn("text-sm text-muted-foreground tabular", className)}>
      {text}
    </p>
  )
}
