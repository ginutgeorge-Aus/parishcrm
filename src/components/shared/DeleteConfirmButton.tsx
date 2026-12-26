"use client"

import { useId, useState, useTransition } from "react"
import { unstable_rethrow } from "next/navigation"
import { cn } from "@/lib/utils"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import type { VariantProps } from "class-variance-authority"
import type { ActionResult } from "@/lib/actions/types"

type ButtonVariant = VariantProps<typeof buttonVariants>["variant"]
type ButtonSize = VariantProps<typeof buttonVariants>["size"]

/**
 * Shared destructive-confirm button. Handles the pending guard:
 * - Disables the confirm button while the action is in flight (prevents double-submit).
 * - Keeps the dialog open on error, surfaces the message inline.
 * - Closes the dialog on success, clears error state on dialog close.
 *
 * Used by delete/archive wrappers across accounting, families, people, and users.
 */
export function DeleteConfirmButton({
  onConfirm,
  title,
  description,
  triggerLabel = "Delete",
  triggerVariant = "ghost",
  triggerSize = "sm",
  triggerClassName = "text-destructive hover:text-destructive",
  confirmLabel = "Delete",
  pendingLabel = "Deleting…",
  disabled = false,
  disabledReason,
  onClose,
  secondaryLabel,
  secondaryPendingLabel,
  onSecondarySuccess,
}: Readonly<{
  onConfirm: () => Promise<ActionResult | { error?: string } | void>
  title: string
  description: React.ReactNode
  triggerLabel?: React.ReactNode
  triggerVariant?: ButtonVariant
  triggerSize?: ButtonSize
  triggerClassName?: string
  confirmLabel?: string
  pendingLabel?: string
  // When disabled, render an inert trigger (no dialog) with a `title` tooltip —
  // used to block deletes on locked accounting periods.
  disabled?: boolean
  disabledReason?: string
  // Called when the dialog closes (Cancel, Escape, outside click) so callers can drop per-dialog state.
  onClose?: () => void
  // Optional second confirm button that runs the same `onConfirm`, then calls `onSecondarySuccess` only when it succeeded
  // (e.g. "Reverse and re-enter" navigates on to a pre-filled form).
  secondaryLabel?: string
  secondaryPendingLabel?: string
  onSecondarySuccess?: () => void
}>) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [secondaryRun, setSecondaryRun] = useState(false)
  const reasonId = useId()

  if (disabled) {
    // Render the reason as visible adjacent text + wire aria-describedby, so keyboard,
    // touch, and screen-reader users can discover why the action is inert — `title`
    // alone is skipped by most screen readers and never shows on touch.
    return (
      <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
        <Button
          variant={triggerVariant}
          size={triggerSize}
          className={cn("max-w-full", triggerClassName)}
          disabled
          aria-describedby={disabledReason ? reasonId : undefined}
        >
          {triggerLabel}
        </Button>
        {disabledReason && (
          <span id={reasonId} className="text-xs text-muted-foreground">
            {disabledReason}
          </span>
        )}
      </span>
    )
  }

  function handleConfirm(afterSuccess?: () => void) {
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof onConfirm>>
      try {
        result = await onConfirm()
      } catch (err) {
        // Redirecting actions (deletePerson, archiveFamily…) reject with Next's
        // redirect control-flow error after a successful mutation — let it
        // through so navigation happens.
        unstable_rethrow(err)
        // A genuine failure (network drop, 500) surfaces inline, not via the
        // route error boundary.
        setError("Something went wrong. Try again.")
        return
      }
      if (result && "error" in result && result.error) {
        setError(result.error)
      } else {
        setOpen(false)
        afterSuccess?.()
      }
    })
  }

  /** Tracks open state; ignores dismissal (Escape/outside click) while the action is in flight so callers' pending UI stays consistent. */
  function handleOpenChange(o: boolean) {
    if (!o && pending) return
    setOpen(o)
    if (!o) {
      setError(null)
      onClose?.()
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogTrigger asChild>
        <Button variant={triggerVariant} size={triggerSize} className={triggerClassName}>
          {triggerLabel}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-sm text-destructive px-6">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={pending} onClick={(e: React.MouseEvent<HTMLButtonElement>) => { e.preventDefault(); setSecondaryRun(false); handleConfirm() }}>
            {pending && !secondaryRun ? pendingLabel : confirmLabel}
          </AlertDialogAction>
          {secondaryLabel && (
            <AlertDialogAction
              disabled={pending}
              onClick={(e: React.MouseEvent<HTMLButtonElement>) => { e.preventDefault(); setSecondaryRun(true); handleConfirm(onSecondarySuccess) }}
            >
              {pending && secondaryRun ? (secondaryPendingLabel ?? pendingLabel) : secondaryLabel}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
