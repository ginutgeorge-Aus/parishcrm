import { TriangleAlert } from "lucide-react"

/**
 * Amber notice shown when an event action succeeded but the push to the public
 * website failed, so the site may be stale (an unpublished or deleted event can
 * still be live there). Stays until the user navigates away, because it needs
 * follow-up (retry via Resync website).
 * @param saved - true after a save, so the copy confirms the save went through.
 */
export function WebsiteSyncWarning({ saved = false }: Readonly<{ saved?: boolean }>) {
  return (
    <div
      role="status"
      className="mb-4 flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
    >
      <TriangleAlert className="h-4 w-4 shrink-0" />
      {saved ? "Saved, but the" : "The"} website could not be updated and may be out of date. An admin can use Resync website on the Events page.
    </div>
  )
}
