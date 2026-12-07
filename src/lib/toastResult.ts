import { toast } from "sonner"
import type { ActionResult, ActionResultWithSuccess } from "@/lib/actions/types"

/**
 * Show a toast for a Server Action result and report whether it succeeded.
 *
 * `{ success }` → success toast. Pair the form's `FormFeedback` with
 * `hideSuccess` so the confirmation is not announced twice.
 * `{ success, warning }` → no toast (inline `FormFeedback` keeps the warning).
 * `{ error }` and `undefined` → no toast: the inline error owns it.
 *
 * @param result The action's return value.
 * @param fallback Success text used when the result carries none.
 * @returns `true` on success, `false` on error or `undefined`.
 */
export function toastResult(result: ActionResult | ActionResultWithSuccess, fallback = "Saved"): boolean {
  if (!result) return false
  if ("error" in result) return false
  // A warning needs action and must not auto-dismiss: leave it to the inline
  // `FormFeedback`, which keeps it on screen.
  if (!result.warning) toast.success(result.success || fallback)
  return true
}
