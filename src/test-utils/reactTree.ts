import type { ReactNode } from "react"

type Props = Record<string, unknown>
export type TreeElement = { type: unknown; props: Props }

/**
 * Finds the first element in an unevaluated React element tree (the value a
 * Server Component page returns) whose component matches `type` — either the
 * component reference or its display name. Walks `children` and any other
 * prop that holds elements (e.g. PageHeader's `actions`), including arrays and
 * other iterables, and tolerates cyclic props.
 * @param node the page's return value
 * @param type component reference or function name to look for
 * @returns the matching element, or null
 */
export function findComponent(node: ReactNode | unknown, type: unknown): TreeElement | null {
  return search(node, type, new WeakSet<object>())
}

function search(node: unknown, type: unknown, seen: WeakSet<object>): TreeElement | null {
  if (!node || typeof node !== "object") return null
  if (seen.has(node)) return null
  seen.add(node)
  if (Array.isArray(node) || (Symbol.iterator in node && !("props" in node))) {
    for (const child of node as Iterable<unknown>) {
      const found = search(child, type, seen)
      if (found) return found
    }
    return null
  }
  const el = node as { type?: unknown; props?: Props }
  const matches =
    el.type === type || (typeof type === "string" && typeof el.type === "function" && el.type.name === type)
  if (matches) return el as TreeElement
  for (const value of Object.values(el.props ?? {})) {
    const found = search(value, type, seen)
    if (found) return found
  }
  return null
}
