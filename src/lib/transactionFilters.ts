// Pure helpers for the transaction list filters — shared by the list page, the
// edit page/action ("back to my filtered list") and the client filter bar.
import { APP_LOCALE } from "@/lib/appConfig"

const LIST_PATH = "/accounting/transactions"

// Allow-list of list filter params. Anything else is dropped so a crafted
// `back` value can't smuggle extra params through the post-save redirect.
const FILTER_KEYS = ["q", "from", "to", "account", "type", "family", "paymentAccount", "reconciled", "fund", "page"] as const

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

type FilterKey = (typeof FILTER_KEYS)[number]

/**
 * Apply the filter allow-list to a raw query string or searchParams object.
 * Only `FILTER_KEYS` with non-empty string values survive. `omit` drops keys;
 * `overrides` replaces a key's raw value (an `undefined` override drops it) -
 * used to forward validated values instead of the raw strings.
 */
function allowListedParams(
  input: string | Record<string, unknown> | undefined | null,
  omit: readonly FilterKey[] = [],
  overrides: Partial<Record<FilterKey, string | undefined>> = {}
): URLSearchParams {
  const out = new URLSearchParams()
  if (input == null) return out
  const src = typeof input === "string" ? Object.fromEntries(new URLSearchParams(input)) : input
  for (const key of FILTER_KEYS) {
    if (omit.includes(key)) continue
    const v = key in overrides ? overrides[key] : src[key]
    if (typeof v === "string" && v !== "") out.set(key, v)
  }
  return out
}

/** Sanitised list query string (no leading "?") from a raw query string or a searchParams object. */
export function transactionListQuery(input: string | Record<string, unknown> | undefined | null): string {
  return allowListedParams(input).toString()
}

/**
 * Query string (no leading "?") for the CSV export link: the same allow-list
 * as the list, minus `page` (the export is unpaginated). `validated` carries
 * the already-validated account/type/paymentAccount values, which replace the
 * raw strings so an invalid one can't reach the export route.
 */
export function transactionExportQuery(
  input: Record<string, unknown>,
  validated: { account: string | undefined; type: string | undefined; paymentAccount: string | undefined }
): string {
  return allowListedParams(input, ["page"], validated).toString()
}

/** Transactions list URL carrying the (sanitised) filters — always a same-origin path. */
export function transactionListHref(query: string | undefined | null): string {
  const qs = transactionListQuery(query)
  return qs ? `${LIST_PATH}?${qs}` : LIST_PATH
}

/** Edit-page URL that remembers the list filters it was opened from. */
export function transactionEditHref(id: number, listQuery: string): string {
  const base = `${LIST_PATH}/${id}/edit`
  return listQuery ? `${base}?back=${encodeURIComponent(listQuery)}` : base
}

/** One removable "active filter" chip: the URL params it clears and its label. */
export type FilterChip = { keys: string[]; label: string }

/** Lookup tables used to turn id-valued filters into readable chip labels. */
export type ChipLookups = {
  accounts: { id: number; code: string; name: string }[]
  families: { id: number; name: string }[]
  paymentAccounts: { id: number; name: string }[]
}

/** Inclusive bounds the list applies when `from`/`to` is missing or invalid (fiscal-year start, last day of the fiscal year). */
export type DateDefaults = { from: string; to: string }

/** `YYYY-MM-DD` that is a real calendar date (mirrors the list query's date parsing). */
function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return false
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
}

/** A positive safe-integer all-digits id, as the list query requires (anything else is dropped there). */
function isId(s: string | null): s is string {
  return s !== null && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s) > 0
}

/**
 * Active filters (from the list's query params) as chips, in display order.
 * `from`/`to` collapse into a single date chip. A chip appears only for a value the
 * list actually applies: malformed ids, bad dates, blank search, a bad `fund`, and
 * an `account`/`paymentAccount` id that doesn't exist are all dropped by the query,
 * so they get no chip. A missing date side shows `dateDefaults` (the bound the list
 * applies) when given, else "…". A `family` id that doesn't exist still filters (to nothing),
 * so it keeps a raw-id chip. `page` and unrecognised params never produce a chip.
 */
export function activeFilterChips(
  params: { get(key: string): string | null },
  lookups: ChipLookups,
  dateDefaults?: DateDefaults
): FilterChip[] {
  const chips: FilterChip[] = []
  const q = params.get("q")?.trim()
  if (q) chips.push({ keys: ["q"], label: `Search: ${q}` })
  const from = params.get("from")
  const to = params.get("to")
  const fromOk = from !== null && isRealDate(from)
  const toOk = to !== null && isRealDate(to)
  if (fromOk || toOk) {
    chips.push({ keys: ["from", "to"], label: `${fromOk ? from : (dateDefaults?.from ?? "…")} → ${toOk ? to : (dateDefaults?.to ?? "…")}` })
  }
  const account = params.get("account")
  const a = isId(account) ? lookups.accounts.find((x) => String(x.id) === String(Number(account))) : undefined
  if (a) chips.push({ keys: ["account"], label: `${a.code} ${a.name}` })
  const type = params.get("type")
  // Only values the list actually applies get a chip; an unrecognised one is ignored by the query, so it must not claim a filter.
  if (type === "INCOME" || type === "EXPENSE") chips.push({ keys: ["type"], label: type === "INCOME" ? "Income" : "Expense" })
  const family = params.get("family")
  if (isId(family)) {
    const f = lookups.families.find((x) => String(x.id) === String(Number(family)))
    chips.push({ keys: ["family"], label: f ? f.name : `Family ${Number(family)}` })
  }
  const pa = params.get("paymentAccount")
  const p = isId(pa) ? lookups.paymentAccounts.find((x) => String(x.id) === String(Number(pa))) : undefined
  if (p) chips.push({ keys: ["paymentAccount"], label: p.name })
  const fund = parseFundParam(params.get("fund"))
  if (fund.kind === "none") chips.push({ keys: ["fund"], label: "No fund" })
  else if (fund.kind === "general") chips.push({ keys: ["fund"], label: "General fund" })
  else if (fund.kind === "id") chips.push({ keys: ["fund"], label: `Fund ${fund.id}` })
  const reconciled = params.get("reconciled")
  if (reconciled === "true" || reconciled === "false") chips.push({ keys: ["reconciled"], label: reconciled === "true" ? "Reconciled" : "Pending" })
  return chips
}

export type MonthOption = { value: string; label: string }

/** Index (year*12 + zero-based month) of a UTC-midnight calendar date. */
function monthIndexOf(d: Date): number {
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
}

/**
 * Every month from the earliest to the latest transaction (always including the
 * current Sydney month), newest first, as `YYYY-MM` options for the Month filter.
 */
export function monthOptions(
  earliest: Date | null,
  latest: Date | null,
  now: { year: number; month: number }
): MonthOption[] {
  const nowIdx = now.year * 12 + (now.month - 1)
  const start = earliest ? Math.min(monthIndexOf(earliest), nowIdx) : nowIdx
  const end = latest ? Math.max(monthIndexOf(latest), nowIdx) : nowIdx
  const fmt = new Intl.DateTimeFormat(APP_LOCALE, { month: "long", year: "numeric", timeZone: "UTC" })
  const out: MonthOption[] = []
  for (let i = end; i >= start; i--) {
    const y = Math.floor(i / 12)
    const m = (i % 12) + 1
    out.push({
      value: `${y}-${String(m).padStart(2, "0")}`,
      label: fmt.format(new Date(Date.UTC(y, m - 1, 1))),
    })
  }
  return out
}

/** First and last calendar day (`YYYY-MM-DD`) of a `YYYY-MM` month, or null if malformed. */
export function monthRange(month: string): { from: string; to: string } | null {
  const m = MONTH_RE.exec(month)
  if (!m) return null
  const lastDay = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate()
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` }
}

/** The `YYYY-MM` month whose full range exactly matches from/to, else "". */
export function monthFromRange(from: string, to: string): string {
  const month = from.slice(0, 7)
  const r = monthRange(month)
  return r && r.from === from && r.to === to ? month : ""
}

/** Parsed `fund` filter value: `none` = unassigned only, `id` = one fund, `general` = that fund plus unassigned rows. */
export type FundParam =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "id"; id: number }
  | { kind: "general"; id: number }
  | { kind: "invalid" }

const FUND_ID_RE = /^\d+$/
const MAX_INT4 = 2147483647

/** Positive int4 from an all-digits string, else null (rejects "12abc", 0, overflow). */
function parsePositiveInt(s: string): number | null {
  if (!FUND_ID_RE.test(s)) return null
  const n = Number(s)
  return n > 0 && n <= MAX_INT4 ? n : null
}

/**
 * Parse the `fund` filter shared by the transactions list, its totals and the CSV export.
 * Accepts `none`, `<id>` and `general:<id>` (the report's folded General row: that fund
 * plus unassigned, `fundId` null, transactions). Absent/empty -> `all`; anything else -> `invalid`
 * (callers drop the filter on the list page and 400 on the export).
 */
export function parseFundParam(raw: string | null | undefined): FundParam {
  if (!raw) return { kind: "all" }
  if (raw === "none") return { kind: "none" }
  if (raw.startsWith("general:")) {
    const id = parsePositiveInt(raw.slice("general:".length))
    return id === null ? { kind: "invalid" } : { kind: "general", id }
  }
  const id = parsePositiveInt(raw)
  return id === null ? { kind: "invalid" } : { kind: "id", id }
}

/**
 * Prisma `where` fragment for a parsed fund filter. `general` expands to
 * OR [{fundId: id}, {fundId: null}] so it matches the fund report's General row.
 * `all`/`invalid` add no constraint.
 */
export function fundWhere(f: FundParam): { fundId: number | null } | { OR: { fundId: number | null }[] } | Record<string, never> {
  switch (f.kind) {
    case "none": return { fundId: null }
    case "id": return { fundId: f.id }
    case "general": return { OR: [{ fundId: f.id }, { fundId: null }] }
    default: return {}
  }
}
