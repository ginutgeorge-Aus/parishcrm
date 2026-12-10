import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/** Semantic tone of a status pill. Text and tint come from theme tokens, so a THEME_* override recolours them. */
export type StatusTone = "neutral" | "success" | "warning" | "danger" | "info" | "accent"

const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "bg-muted text-muted-foreground",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  danger: "bg-destructive/10 text-destructive",
  info: "bg-info/10 text-info",
  accent: "bg-gold/15 text-gold-foreground",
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
