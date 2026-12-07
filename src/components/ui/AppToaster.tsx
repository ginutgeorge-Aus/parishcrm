"use client"

import { Toaster } from "sonner"
// Bundled stylesheet: sonner's runtime <style> injection carries no nonce, so
// the production CSP (`style-src 'self' 'nonce-…'`) drops it. This `<link>`
// is covered by `'self'`.
import "sonner/dist/styles.css"

/**
 * App-wide toast host. Mount once (see `Providers`). Toasts are announced to
 * screen readers by sonner's own `aria-live` region.
 */
export function AppToaster() {
  return <Toaster position="bottom-right" closeButton richColors duration={4000} />
}
