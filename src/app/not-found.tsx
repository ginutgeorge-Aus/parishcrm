import type { Metadata } from "next"
import Link from "next/link"

export const metadata: Metadata = { title: "Page not found" }

/**
 * Custom root 404 page. Next's built-in not-found UI emits an un-nonced
 * `<style>` element, which the production CSP (`style-src 'self' 'nonce-…'`,
 * see `src/lib/csp.ts`) blocks. This page uses only Tailwind classes and
 * renders no `<style>` element or inline style attribute.
 *
 * @returns The 404 page markup.
 */
export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="text-center">
        <h2 className="text-lg font-semibold text-foreground mb-2">Page not found</h2>
        <p className="text-sm text-muted-foreground mb-4">The page you are looking for does not exist.</p>
        <Link
          href="/"
          className="rounded-[4px] bg-[#111111] px-4 py-2 text-sm font-medium text-white hover:bg-[#1a1a1a] transition-colors"
        >
          Go home
        </Link>
      </div>
    </div>
  )
}
