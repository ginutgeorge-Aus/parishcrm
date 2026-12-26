/**
 * Split a comma-separated recipient header value on commas that sit outside "quoted display names".
 * Quote state is derived only from the text before each comma (honouring backslash escapes inside
 * quotes), so a malformed later entry with an unmatched quote cannot absorb earlier recipients.
 * @param list comma-separated addresses
 * @returns the raw (untrimmed) parts
 */
export function splitOutsideQuotes(list: string): string[] {
  const parts: string[] = []
  let start = 0
  let inQuote = false
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (inQuote && ch === "\\") i++ // escaped char inside a quoted string
    else if (ch === '"') inQuote = !inQuote
    else if (ch === "," && !inQuote) {
      parts.push(list.slice(start, i))
      start = i + 1
    }
  }
  parts.push(list.slice(start))
  return parts
}
