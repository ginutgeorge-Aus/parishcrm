import { WHATS_NEW } from "@/lib/whatsNew"
import { PageHeader } from "@/components/shared/PageHeader"

export const metadata = { title: "What's New" }

// Full release-notes history. All authenticated roles may view (no guard) —
// product news, no sensitive data. The (dashboard) layout enforces auth.
export default async function WhatsNewPage() {
  return (
    <div className="max-w-3xl">
      <PageHeader className="mb-6" title="What's New" />

      {WHATS_NEW.length === 0 ? (
        <p className="text-sm text-muted-foreground">No release notes yet.</p>
      ) : (
        <ol className="space-y-6">
          {WHATS_NEW.map((e) => (
            <li key={e.version} className="border-b border-border pb-4">
              <div className="flex items-baseline gap-3">
                <span className="text-lg font-semibold text-foreground">{e.version}</span>
                <span className="text-xs text-muted-foreground">{e.date}</span>
              </div>
              <ul className="mt-2 list-disc pl-5 text-sm text-muted-foreground space-y-1">
                {e.highlights.map((h, i) => (
                  <li key={`${e.version}-${i}`}>{h}</li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
