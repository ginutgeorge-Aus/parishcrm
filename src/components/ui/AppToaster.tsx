"use client"

import { Toaster } from "sonner"
// Bundled stylesheet: sonner still tries to inject a <style> at load, but that
// tag carries no nonce, so the production CSP (`style-src 'self' 'nonce-…'`)
// blocks it (one console violation per page load). This file-based sheet is
// covered by `'self'` and does the real styling.
import "sonner/dist/styles.css"

/**
 * App-wide toast host. Mount once (see `Providers`). Toasts are announced to
 * screen readers by sonner's own `aria-live` region.
 */
export function AppToaster() {
  return <Toaster position="bottom-right" closeButton richColors duration={4000} />
}
