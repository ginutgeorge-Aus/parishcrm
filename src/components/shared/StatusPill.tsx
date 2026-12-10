import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/**
 * Semantic tone of a status pill. Text and tint come from theme tokens, so a THEME_* override recolours them.
 * Status tints are 5% so text stays >= 4.5:1 (AA) on the cream page background, not just on cards.
 */
export type StatusTone = "neutral" | "success" | "warning" | "danger" | "info" | "accent"

const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "bg-muted text-muted-foreground",
  success: "bg-success/5 text-success",
  warning: "bg-warning/5 text-warning",
  danger: "bg-destructive/5 text-destructive",
  info: "bg-info/5 text-info",
  accent: "bg-gold/10 text-gold-foreground",
}

/**
 * Small rounded status label for list rows (Active, Pending, Locked…).
 * The text always states the status, so colour is never the only signal.
 *
 * @param tone semantic colour; defaults to `neutral`
 * @param children visible label
 * @param className extra classes merged last
 */
export function StatusPill({
  tone = "neutral",
  children,
  className,
}: Readonly<{ tone?: StatusTone; children: ReactNode; className?: string }>) {
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        TONE_CLASS[tone],
        className
      )}
    >
      {children}
    </span>
  )
}
