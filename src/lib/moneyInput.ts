import { toCents } from "@/lib/formatting"

/**
 * Strip what people type into a money box besides the number: thousands commas,
 * spaces and a leading `$`. Commas go only when they sit in proper thousands
 * groups (`1,234`), so a decimal-comma typo like `12,50` or `1,00` is left intact
 * and later rejected instead of silently becoming 1250 or 100. Does not validate.
 * @param raw text as typed, e.g. `$1,234.5`
 * @returns the text without those characters, e.g. `1234.5`
 */
export function cleanMoneyInput(raw: string): string {
  const noSpace = raw.replace(/\s/g, "").replace(/^\$/, "")
  return /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(noSpace) ? noSpace.replace(/,/g, "") : noSpace
}

/**
 * True for a keystroke-safe partial money value: digits with at most two
 * decimals (`""`, `12`, `12.`, `.5`, `12.50`). Used to reject typos live.
 */
export function isPartialMoney(clean: string): boolean {
  return /^\d*\.?\d{0,2}$/.test(clean)
}

export type ParsedMoney =
  | { ok: true; normalized: string; cents: number }
  | { ok: false; normalized: string; cents: null }

/**
 * Parse a money text box. Commas, spaces and a leading `$` are accepted and
 * stripped. Valid input has at least one digit and at most two decimals; it is
 * returned as a plain 2dp string (`"1,234.5"` -> `"1234.50"`). Empty or invalid
 * input returns `ok: false` with the cleaned text so the server can still reject it.
 * @param raw text as typed
 * @returns parsed result
 */
export function parseMoneyInput(raw: string): ParsedMoney {
  const clean = cleanMoneyInput(raw)
  if (!isPartialMoney(clean) || !/\d/.test(clean)) return { ok: false, normalized: clean, cents: null }
  const cents = toCents(clean)
  if (Number.isNaN(cents)) return { ok: false, normalized: clean, cents: null }
  const whole = Math.floor(cents / 100)
  const frac = String(cents % 100).padStart(2, "0")
  return { ok: true, normalized: `${whole}.${frac}`, cents }
}
