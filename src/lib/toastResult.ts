import { toast } from "sonner"
import type { ActionResult, ActionResultWithSuccess } from "@/lib/actions/types"

/**
 * Show a toast for a Server Action result and report whether it succeeded.
 *
 * `{ success }` → success toast (or a warning toast when `warning` is set).
 * `{ error }` and `undefined` → no toast: the inline `FormError` owns errors,
 * so a toast would duplicate it.
 *
 * @param result The action's return value.
 * @param fallback Success text used when the result carries none.
 * @returns `true` on success, `false` on error or `undefined`.
 */
export function toastResult(result: ActionResult | ActionResultWithSuccess, fallback = "Saved"): boolean {
  if (!result) return false
  if ("error" in result) return false
  if (result.warning) toast.warning(result.warning)
  else toast.success(result.success || fallback)
  return true
}
