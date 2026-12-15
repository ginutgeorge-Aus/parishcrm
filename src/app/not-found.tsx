import type { Metadata } from "next"
import Link from "next/link"
import { getChurchSettings } from "@/lib/churchSettings"

export const metadata: Metadata = { title: "Page not found" }

/**
 * Church name for the 404 header. A 404 must still render when settings cannot
 * be read (database down), so any failure falls back to no name.
 */
async function safeChurchName(): Promise<string> {
  try {
    return (await getChurchSettings()).name
  } catch {
    return ""
  }
}

/**
 * Custom root 404 page, branded like the public layout (crest and church name).
 * Next's built-in not-found UI emits an un-nonced `<style>` element, which the
 * production CSP (`style-src 'self' 'nonce-…'`, see `src/lib/csp.ts`) blocks.
 * This page uses only Tailwind classes and renders no `<style>` element or
 * inline style attribute.
 *
 * @returns The 404 page markup.
 */
export default async function NotFound() {
  const churchName = await safeChurchName()
  return (
    <div className="flex min-h-[100dvh] w-full max-w-full flex-col overflow-x-clip bg-muted">
      <header className="flex items-center gap-3 border-b border-border bg-card px-4 py-3 sm:px-6">
        <span className="flex items-center rounded bg-background p-0.5">
          {/* Plain <img>: the crest comes from a same-origin API route, so next/image optimisation adds nothing here. */}
          {/* eslint-disable-next-line @next/next/no-img-element -- crest served by /api/branding, not a static asset */}
          <img src="/api/branding/crest-header" alt="" width={56} height={64} className="h-8 w-auto" />
        </span>
        {churchName && <span className="font-bold text-foreground">{churchName}</span>}
      </header>
      <main className="flex flex-1 items-center justify-center px-4">
        <div className="text-center">
          <h1 className="mb-2 text-lg font-semibold text-foreground">Page not found</h1>
          <p className="mb-4 text-sm text-muted-foreground">
            The page you are looking for does not exist, or the link may have changed.
          </p>
          <Link
            href="/"
            className="inline-block rounded-[4px] bg-[#111111] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1a1a1a]"
          >
            Go home
          </Link>
        </div>
      </main>
    </div>
  )
}
