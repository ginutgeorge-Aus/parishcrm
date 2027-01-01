// The petty-cash `importKey` column is plaintext and unique; the payee/donor
// text inside it is stored as a keyed digest:
//   [occurrence:n:]<date>|<type>|<accountId>|<cents>|h:<hex>
//
// Imports `./cryptoCore` directly (not the `server-only` `@/lib/crypto`) so the
// `scripts/hash-pettycash-importkey.ts` backfill can share it under plain tsx.
import { hmacPettyCashImportText } from "./cryptoCore"
import { toCents, type Money } from "./formatting"
import type { RowType } from "./pettyCashImport"

const KEY_RE = /^((?:occurrence:\d+:)?\d{4}-\d{2}-\d{2}\|(?:receipt|expense)\|\d+\|-?\d+\|)([\s\S]*)$/
const HASHED_TEXT_RE = /^h:[0-9a-f]{64}$/

const digest = (normalised: string) => `h:${hmacPettyCashImportText(normalised)}`

/**
 * The text part of a freshly computed import key; empty text stays empty.
 * @param text - payee, donor or notes text
 */
export function importKeyText(text: string): string {
  const normalised = text.trim().toLowerCase()
  return normalised ? digest(normalised) : ""
}

/** True when a stored import key still holds plaintext text. Needs no key. */
export function hasPlaintextImportKey(key: string): boolean {
  const text = KEY_RE.exec(key)?.[2]
  return !!text && !HASHED_TEXT_RE.test(text)
}

/**
 * Bring a stored import key to the current form. Idempotent; keys with no text
 * or of another shape are returned unchanged.
 * @param key - the stored importKey
 */
export function hashStoredImportKey(key: string): string {
  if (!hasPlaintextImportKey(key)) return key
  const [, head, text] = KEY_RE.exec(key)!
  return `${head}${digest(text)}`
}

/**
 * Identity for idempotent re-import: a row equals an existing entry when date,
 * type, account, amount and the free text (notes for receipts / payee for
 * expenses) all match. The text goes in as a keyed digest.
 */
export function dedupeKey(e: { date: Date; type: RowType; accountId: number; amount: Money; text: string }): string {
  // Key on exact integer cents: a CSV row carries its raw amount string
  // and an existing DB entry its Decimal — both normalise to the same cents, so
  // a re-import is recognised as a duplicate regardless of float representation.
  return [e.date.toISOString().slice(0, 10), e.type, e.accountId, toCents(e.amount), importKeyText(e.text)].join("|")
}
