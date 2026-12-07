import type { ReactNode } from "react"

type Props = Record<string, unknown>
export type TreeElement = { type: unknown; props: Props }

/**
 * Finds the first element in an unevaluated React element tree (the value a
 * Server Component page returns) whose component matches `type` — either the
 * component reference or its display name. Walks `children` and any other
 * prop that holds elements (e.g. PageHeader's `actions`).
 * @param node the page's return value
 * @param type component reference or function name to look for
 * @returns the matching element, or null
 */
export function findComponent(node: ReactNode | unknown, type: unknown): TreeElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findComponent(child, type)
      if (found) return found
    }
    return null
  }
  if (!node || typeof node !== "object") return null
  const el = node as { type?: unknown; props?: Props }
  const matches =
    el.type === type || (typeof type === "string" && typeof el.type === "function" && el.type.name === type)
  if (matches) return el as TreeElement
  for (const value of Object.values(el.props ?? {})) {
    const found = findComponent(value, type)
    if (found) return found
  }
  return null
}
