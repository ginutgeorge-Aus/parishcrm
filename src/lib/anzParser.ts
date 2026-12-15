import { toCents } from "@/lib/formatting"
import { XFER_OUT_PREFIX } from "@/lib/xferRefs"
import { DESC_SEGMENT_MAX, IMPORT_REF_PREFIX_RE } from "@/lib/bankRefMask"

export type ParsedRow = {
  date: string
  description: string
  details: string
  amount: string
  type: "INCOME" | "EXPENSE"
  bankRef: string
  // Cross-format dedup signature: the account/date/amount/description portion that
  // BOTH the statement (ANZ_) and report (ANZTR_) bankRef formats embed. Because it
  // omits the format-specific suffix (running balance vs per-key seq) and prefix,
  // the SAME real transaction yields the SAME dedupKey whether imported as a
  // Statement or a Transaction Report — so a cross-format re-import can be deduped
  // even though the two exact bankRefs differ.
  dedupKey: string
  // Legacy-format rows infer INCOME/EXPENSE from the running-balance direction.
  // When the balance is unchanged we cannot tell a deposit from a withdrawal, so
  // the `type` above is a guess only — the review UI must force a manual choice
  // before import rather than silently posting a wrong sign.
  ambiguousType?: boolean
  // Statement rows only: the running balance printed on this row is not the
  // previous balance plus/minus this row's amount, so the row (or one before it)
  // was mis-parsed or a block between them was skipped. Review must surface it.
  balanceMismatch?: boolean
}

// A transaction block the parser could not turn into a row. Date is ISO when it
// could be resolved (else the raw "DD MMM" text); amount is the first money
// token in the block, or null when none was printed.
export type SkippedBlock = { date: string; amount: string | null }

export type ParseResult = {
  rows: ParsedRow[]
  period: { from: string; to: string }
  accountNumber: string
  errors: string[]
  // Whole-file rejection with a user-facing message (e.g. non-AUD currency,
  // multi-account OFX). When set, rows is empty and the route returns 400 with it.
  fatalError?: string
  // QIF only: every date in the file read the same as DD/MM and MM/DD, so the
  // parser used the caller's/default order and the UI must let the user confirm.
  dateFormatAmbiguous?: boolean
  // Blocks dropped by the parser (statement + report parsers), so the review
  // screen can show exactly which date/amount is missing from the import.
  skippedBlocks?: SkippedBlock[]
  // Non-fatal completeness warnings (e.g. parsed rows do not sum to the
  // statement's own totals line).
  warnings?: string[]
  // Statement parser only: the opening balance and last running balance the statement
  // printed (signed dollar strings, null when not found), so review can compare them
  // with the imported totals as a completeness check (AUD-3-13).
  statementBalances?: { opening: string | null; closing: string | null }
}

const MONTH_MAP: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
}

function toIso(day: string, month: string, year: number): string | null {
  const code = MONTH_MAP[month.slice(0, 3).toUpperCase()]
  if (!code) return null
  // Reject impossible calendar dates (31 APR, 29 FEB in a non-leap year). Without
  // this the string "2026-02-31" passes downstream shape checks, then new Date()
  // rolls it into March and posts the transaction under the wrong period.
  const d = Number.parseInt(day, 10)
  const mo = Number.parseInt(code, 10)
  const dt = new Date(Date.UTC(year, mo - 1, d))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return `${year}-${code}-${day.padStart(2, "0")}`
}

type PeriodParse =
  | { ok: true; period: { from: string; to: string }; fromYear: number; toYear: number }
  | { ok: false; period: { from: string; to: string }; error: string }

// Shared statement-period extraction for both parsers: match the
// "<day> <month> <year> TO/to <day> <month> <year>" header, resolve both ends
// to ISO dates via toIso/MONTH_MAP, and report an unrecognized month by name.
// Callers differ only in the period regex (case + "TO"/"to" spelling).
function parsePeriod(text: string, periodRe: RegExp): PeriodParse {
  const periodMatch = periodRe.exec(text)
  if (!periodMatch) {
    return { ok: false, period: { from: "", to: "" }, error: "Could not find statement period" }
  }
  const [, fromDay, fromMonth, fromYearStr, toDay, toMonth, toYearStr] = periodMatch
  const fromYear = Number.parseInt(fromYearStr)
  const toYear = Number.parseInt(toYearStr)
  const fromIso = toIso(fromDay, fromMonth, fromYear)
  const toIsoDate = toIso(toDay, toMonth, toYear)
  if (!fromIso || !toIsoDate) {
    const bad = !fromIso ? `${fromDay} ${fromMonth} ${fromYear}` : `${toDay} ${toMonth} ${toYear}`
    return {
      ok: false,
      period: { from: fromIso ?? "", to: toIsoDate ?? "" },
      error: `Unrecognized month or invalid date "${bad}" in statement period`,
    }
  }
  return { ok: true, period: { from: fromIso, to: toIsoDate }, fromYear, toYear }
}

// Shared statement-date-range guard ( for parseAnzStatement, for
// parseAnzTransactionReport): a year-wrap/year-decrement heuristic in either
// parser's block-grouping can mis-assign a transaction's year on a malformed
// or merged statement. Reject anything outside the statement period instead
// of silently importing a mis-dated transaction — one shared function means a
// future date-bound fix can't land in one parser and miss the other.
function assertWithinPeriod(
  date: string,
  period: { from: string; to: string },
  blockLabel: string,
  errors: string[]
): boolean {
  if (date < period.from || date > period.to) {
    errors.push(`Transaction date ${date} outside statement period ${period.from}–${period.to}: ${blockLabel}`)
    return false
  }
  return true
}

// Shared block-grouping: both parsers window their transaction table
// text down to trimmed, non-blank lines, then group them into per-transaction
// blocks starting at each DD MMM date line. They differ in what else a line
// might do — parseAnzStatement captures an opening balance and skips fixed
// header/footer strings; parseAnzTransactionReport tracks a "MMM YYYY"
// year-separator and skips its own header/footer patterns — so `beforeGroup`
// runs first per line and returning true drops that line from grouping
// entirely (its side effect, if any, has already been applied by the caller).
const MAX_BLOCK_LINES = 200

function groupIntoBlocks<T>(
  lines: string[],
  makeBlock: (dateLine: string) => T,
  pushLine: (block: T, line: string) => void,
  beforeGroup: (line: string) => boolean
): T[] {
  const blocks: T[] = []
  let current: T | null = null
  // Cap lines appended to a single block: a malformed/adversarial PDF with a long
  // run of non-date text between two date lines would otherwise grow one row's
  // `details` unbounded (up to the whole document). 200 lines/transaction is far
  // beyond any legitimate multi-line description; extra lines are dropped.
  let blockLineCount = 0
  for (const line of lines) {
    if (beforeGroup(line)) continue
    if (DATE_LINE_RE.test(line)) {
      if (current) blocks.push(current)
      current = makeBlock(line)
      blockLineCount = 0
    } else if (current && blockLineCount < MAX_BLOCK_LINES) {
      pushLine(current, line)
      blockLineCount++
    }
  }
  if (current) blocks.push(current)
  return blocks
}

// Parse a money token to exact integer cents. Handles thousands separators, an
// optional leading minus, and an optional trailing DR/CR overdrawn marker — ANZ
// prints an overdrawn running balance as "1,234.56 DR" and occasionally a
// reversal/negative amount with a leading minus, both of which previously matched
// no pattern and dropped the whole transaction. Parsing straight to cents
// (rather than parseFloat → Math.round(*100)) keeps the bankRef dedup key stable:
// Math.round of a binary float can flip the cents on edge values, producing a
// different key on re-import and a double-post.
function parseMoneyCents(str: string): number {
  const trimmed = str.trim()
  const drcr = /(DR|CR)$/i.exec(trimmed)
  const cleaned = trimmed.replace(/\s?(?:DR|CR)$/i, "").replace(/,/g, "").trim()
  const cents = toCents(cleaned) // toCents already honours a leading '-'
  return drcr?.[1].toUpperCase() === "DR" ? -Math.abs(cents) : cents
}

// Balance is signed (overdrawn = negative). Kept as a named alias for the many
// call sites that read a running balance.
function parseBalance(str: string): number {
  return parseMoneyCents(str)
}

// Render integer cents back to a positive magnitude decimal string ("60.00").
function centsToDecimalString(cents: number): string {
  const abs = Math.abs(cents)
  return `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`
}

/** Signed dollar string for a running balance in cents (overdrawn = leading minus); null stays null. */
function signedBalanceString(cents: number | null): string | null {
  if (cents === null) return null
  return `${cents < 0 ? "-" : ""}${centsToDecimalString(cents)}`
}

/**
 * Describe a block the parser dropped: its date (ISO when resolvable, else the
 * raw "DD MMM") and the first money token it contains (magnitude, or null).
 *
 * @param blockLines - the block's lines, first line being the DD MMM date line
 * @param year - the year to resolve the date with
 * @returns the date + amount shown to the reviewer
 */
function describeSkippedBlock(blockLines: string[], year: number): SkippedBlock {
  const dm = DATE_LINE_RE.exec(blockLines[0])
  const date = dm ? (toIso(dm[1], dm[2], year) ?? `${dm[1]} ${dm[2]}`) : blockLines[0].slice(0, 12)
  const money = /-?[\d,]+\.\d{2}/.exec(blockLines.join(" "))
  return { date, amount: money ? amountMagnitude(money[0]) : null }
}

/**
 * Compare the parsed rows with the statement's own "TOTALS AT END OF PERIOD"
 * line (withdrawals then deposits, when it prints amounts). Returns a warning
 * when either sum differs, else null (also null when no totals are printed).
 *
 * @param text - the statement text from the totals marker onwards
 * @param rows - parsed rows
 * @returns a user-facing warning or null
 */
function checkStatementTotals(text: string, rows: ParsedRow[]): string | null {
  const m = /TOTALS AT END OF PERIOD[ \t]*\$?[ \t]*([\d,]+\.\d{2})[ \t]+\$?[ \t]*([\d,]+\.\d{2})/.exec(text)
  if (!m) return null
  const sum = (type: ParsedRow["type"]) => rows.filter((r) => r.type === type).reduce((a, r) => a + toCents(r.amount), 0)
  const [wd, dep] = [sum("EXPENSE"), sum("INCOME")]
  if (wd === parseMoneyCents(m[1]) && dep === parseMoneyCents(m[2])) return null
  return `Imported withdrawals $${centsToDecimalString(wd)} and deposits $${centsToDecimalString(dep)} do not match the statement totals ($${m[1]} / $${m[2]}). Some transactions may be missing or mis-read.`
}

// Normalize a transaction amount token to a positive magnitude decimal string.
// Direction is carried by `type` (deposit/withdrawal column or balance change),
// so a leading minus or DR/CR marker on the amount is stripped to a magnitude
//. "-60.00" / "60.00 DR" / "6,000.00" → "60.00" / "60.00" / "6000.00".
function amountMagnitude(raw: string): string {
  return centsToDecimalString(parseMoneyCents(raw))
}

// The cross-format dedup signature shared by both bankRef builders.
// Non-alphanumeric characters (including underscores) are stripped so the key
// contains only the field separators added here — making it unambiguously
// recoverable from a stored bankRef via contentKeyFromBankRef.
export function bankRefContentKey(accountNumber: string, date: string, amount: string, description: string): string {
  const desc = description.replace(/[^A-Za-z0-9]/g, "").slice(0, DESC_SEGMENT_MAX).toUpperCase()
  return `${accountNumber}_${date.replace(/-/g, "")}_${amount}_${desc}`
}

// Recover the cross-format content key from a stored bankRef of any imported
// format (ANZ_, ANZTR_, OFX_, QIF_). Returns null for a manually-keyed ref or a petty-cash paired
// leg (XFER_OUT_*), which have no bank-line content key. Split-sibling suffixes
// ("#2", "#3" …) are stripped first.
export function contentKeyFromBankRef(bankRef: string): string | null {
  if (bankRef.startsWith(XFER_OUT_PREFIX)) return null
  const prefix = IMPORT_REF_PREFIX_RE.exec(bankRef)
  if (!prefix) return null
  const body = bankRef.slice(prefix[0].length).replace(/#\d+$/, "")
  const parts = body.split("_")
  // acct_date_amount_desc_suffix — at least 5 segments (desc may be empty).
  if (parts.length < 5) return null
  return parts.slice(0, -1).join("_")
}

function makeBankRef(accountNumber: string, date: string, amount: string, description: string, balanceCents: number): string {
  return `ANZ_${bankRefContentKey(accountNumber, date, amount, description)}_${balanceCents}`
}

const DATE_LINE_RE = /^(\d{2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(.*)/
const BARE_DATE_LINE_RE = /^\d{2}\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*$/
// A money token: thousands separators, 2 decimals, optional leading minus and
// optional trailing DR/CR overdrawn marker.
const AMT = String.raw`-?[\d,]+\.\d{2}(?:\s?(?:DR|CR))?`
// Legacy format — two bare amounts on a line: "60.00 51,768.94"
const TWO_AMOUNTS_ONLY_RE = new RegExp(String.raw`^(${AMT})\s+(${AMT})$`)
// Legacy format — amounts inline with description: "PAYMENT FROM JACK 60.00 51,768.94"
const ENDS_WITH_TWO_AMOUNTS_RE = new RegExp(String.raw`^(.*?)\s+(${AMT})\s+(${AMT})$`)
// "blank" column format (ANZ Business Extra) — deposit: "blank 60.00 51,768.94"
const DEPOSIT_ONLY_RE = new RegExp(String.raw`^blank\s+(${AMT})\s+(${AMT})$`)
// "blank" column format — withdrawal: "6,000.00 blank 46,793.04"
const WITHDRAWAL_ONLY_RE = new RegExp(String.raw`^(${AMT})\s+blank\s+(${AMT})$`)
// "blank" column format — deposit inline: "DESCRIPTION blank 60.00 51,768.94"
const INLINE_DEPOSIT_RE = new RegExp(String.raw`^(.*?)\s+blank\s+(${AMT})\s+(${AMT})$`)
// "blank" column format — withdrawal inline: "DESCRIPTION 6,000.00 blank 46,793.04"
const INLINE_WITHDRAWAL_RE = new RegExp(String.raw`^(.*?)\s+(${AMT})\s+blank\s+(${AMT})$`)

const SKIP_PATTERNS = [
  "OPENING BALANCE",
  "TOTALS AT END OF PAGE",
  "TOTALS AT END OF PERIOD",
  "Date Transaction Details",
  "Withdrawals ($)",
  "Deposits ($)",
]

type AnzAmountMatch = {
  desc: string | null
  amountStr: string
  balance: number
  explicitType: "INCOME" | "EXPENSE" | null
}

// Tries each Business Extra Statement amount-line shape in turn — "blank"
// column deposit/withdrawal (own-line and inline-with-description) then the
// legacy two-bare-amounts formats. Returns null when the line matches none of
// them (a plain description/detail line).
function tryParseAnzAmountLine(line: string): AnzAmountMatch | null {
  // "blank" format — deposit only: "blank 60.00 51,768.94"
  const depOnly = DEPOSIT_ONLY_RE.exec(line)
  if (depOnly) return { desc: null, amountStr: amountMagnitude(depOnly[1]), balance: parseBalance(depOnly[2]), explicitType: "INCOME" }
  // "blank" format — withdrawal only: "6,000.00 blank 46,793.04"
  const wdOnly = WITHDRAWAL_ONLY_RE.exec(line)
  if (wdOnly) return { desc: null, amountStr: amountMagnitude(wdOnly[1]), balance: parseBalance(wdOnly[2]), explicitType: "EXPENSE" }
  // "blank" format — deposit inline: "DESCRIPTION blank 60.00 51,768.94"
  const inlineDep = INLINE_DEPOSIT_RE.exec(line)
  if (inlineDep?.[1].trim())
    return { desc: inlineDep[1].trim(), amountStr: amountMagnitude(inlineDep[2]), balance: parseBalance(inlineDep[3]), explicitType: "INCOME" }
  // "blank" format — withdrawal inline: "DESCRIPTION 6,000.00 blank 46,793.04"
  const inlineWd = INLINE_WITHDRAWAL_RE.exec(line)
  if (inlineWd?.[1].trim())
    return { desc: inlineWd[1].trim(), amountStr: amountMagnitude(inlineWd[2]), balance: parseBalance(inlineWd[3]), explicitType: "EXPENSE" }
  // Legacy format — exactly two amounts: "60.00 51,768.94"
  const exact = TWO_AMOUNTS_ONLY_RE.exec(line)
  if (exact) return { desc: null, amountStr: amountMagnitude(exact[1]), balance: parseBalance(exact[2]), explicitType: null }
  // Legacy format — inline: "PAYMENT FROM JACK 60.00 51,768.94"
  const inline = ENDS_WITH_TWO_AMOUNTS_RE.exec(line)
  if (inline?.[1].trim()) return { desc: inline[1].trim(), amountStr: amountMagnitude(inline[2]), balance: parseBalance(inline[3]), explicitType: null }
  return null
}

const STATEMENT_PERIOD_RE = /(\d{1,2})\s+([A-Z]+)\s+(\d{4})\s+TO\s+(\d{1,2})\s+([A-Z]+)\s+(\d{4})/

// The opening balance keeps its sign (leading minus or DR marker) like a running balance does.
const OPENING_ALONE_RE = new RegExp(String.raw`^(${AMT})$`)
const OPENING_INLINE_RE = new RegExp(String.raw`(${AMT})\s*$`)

type OpeningBalanceState = { value: number | null; captureNext: boolean }

// `beforeGroup` for parseAnzStatement's groupIntoBlocks: captures the opening
// balance so the first legacy (bare-amount) transaction can be classified by
// comparing against it, instead of defaulting to INCOME. The amount may be
// inline ("OPENING BALANCE 10,000.00") or on the following line. Also drops
// SKIP_PATTERNS lines and lone page-number lines from block-grouping. Mutates
// `state` in place so the caller can read the resolved balance after grouping.
function makeStatementBeforeGroup(state: OpeningBalanceState): (line: string) => boolean {
  return (line: string) => {
    if (state.captureNext) {
      state.captureNext = false
      const m = OPENING_ALONE_RE.exec(line)
      if (m) { state.value = parseBalance(m[1]); return true }
    }
    if (SKIP_PATTERNS.some((p) => line.includes(p))) {
      if (line.includes("OPENING BALANCE")) {
        const m = OPENING_INLINE_RE.exec(line)
        if (m) state.value = parseBalance(m[1])
        else state.captureNext = true
      }
      return true
    }
    if (/^\d{4}$/.test(line)) return true
    return false
  }
}

type StatementYearState = { currentYear: number; prevMonthNum: number | null }
type StatementBalanceState = { prevBalance: number | null }

// Parses a single DD-MMM transaction block (as grouped by groupIntoBlocks)
// into a ParsedRow, or returns null when the block is skipped — the reason
// (if any) is pushed onto `errors`, mirroring the `continue`s this replaces.
// Mutates `yearState`/`balanceState` in place across calls, exactly as the
// original loop's outer `let`s did (year-wrap heuristic, running balance).
function parseStatementBlock(
  block: string[],
  period: { from: string; to: string },
  accountNumber: string,
  yearState: StatementYearState,
  balanceState: StatementBalanceState,
  errors: string[]
): ParsedRow | null {
  const dateMatch = DATE_LINE_RE.exec(block[0])
  if (!dateMatch) return null
  const [, day, month, firstLineRest] = dateMatch

  const monthNum = Number.parseInt(MONTH_MAP[month])
  if (yearState.prevMonthNum !== null && monthNum < yearState.prevMonthNum) yearState.currentYear++
  yearState.prevMonthNum = monthNum

  const date = toIso(day, month, yearState.currentYear)
  if (date === null) {
    errors.push(`Invalid date in transaction: ${block[0]}`)
    return null
  }
  // The monotonic year-wrap heuristic above assumes chronologically ordered
  // months. Malformed/merged statements can violate that and yield a date in
  // the wrong year — reject anything outside the statement period rather than
  // silently importing a mis-dated transaction.
  if (!assertWithinPeriod(date, period, block[0], errors)) return null
  const descLines: string[] = []
  let amountStr: string | null = null
  let balance: number | null = null
  let explicitType: "INCOME" | "EXPENSE" | null = null

  const consumeLine = (line: string) => {
    // Parse the amount/balance once. Later lines fall through to the
    // description-continuation branch below — an early `return` here dropped
    // every detail line that appears AFTER the amount line in a block.
    if (amountStr === null) {
      const parsed = tryParseAnzAmountLine(line)
      if (parsed) {
        if (parsed.desc) descLines.push(parsed.desc)
        amountStr = parsed.amountStr
        balance = parsed.balance
        explicitType = parsed.explicitType
        return
      }
    }
    // Description/detail line — captured whether it precedes OR follows the
    // amount line. Skip EFFECTIVE DATE lines (settlement-date noise).
    if (/^EFFECTIVE DATE/.test(line)) return
    if (line) descLines.push(line)
  }

  if (firstLineRest.trim()) consumeLine(firstLineRest.trim())
  for (let i = 1; i < block.length; i++) consumeLine(block[i])

  if (amountStr === null || balance === null) {
    errors.push(`Could not parse amounts for: ${block[0]}`)
    return null
  }

  // A legacy row (no explicit deposit/withdrawal column) whose sign can't be
  // derived from the running balance is undecidable — flag it for manual review
  // instead of silently posting a guessed type:
  //   - equal balance: a deposit that left the balance unchanged would flip to
  //     EXPENSE;
  //   - null prevBalance (opening balance missed/unparsed): the first row would
  //     silently default to INCOME even when it's a withdrawal.
  const prevBalance = balanceState.prevBalance
  const ambiguousType = explicitType == null && (prevBalance === null || balance === prevBalance)
  const type: "INCOME" | "EXPENSE" =
    explicitType ?? (prevBalance === null || balance > prevBalance ? "INCOME" : "EXPENSE")
  balanceState.prevBalance = balance

  // Where the statement prints a previous balance, previous +/- amount must equal
  // this row's balance. Ambiguous rows are already flagged for manual review.
  const amountCents = toCents(amountStr)
  const expected = prevBalance === null ? null : type === "INCOME" ? prevBalance + amountCents : prevBalance - amountCents
  const balanceMismatch = !ambiguousType && expected !== null && expected !== balance

  const description = descLines[0] ?? ""
  const details = descLines.join(" | ")
  const dedupKey = bankRefContentKey(accountNumber, date, amountStr, description)
  const bankRef = makeBankRef(accountNumber, date, amountStr, description, balance)

  return {
    date, description, details, amount: amountStr, type, bankRef, dedupKey,
    ...(ambiguousType && { ambiguousType: true }),
    ...(balanceMismatch && { balanceMismatch: true }),
  }
}

// The running balance on the last amount line printed anywhere in the table (skipped blocks
// included), or null when no line carries one.
function lastPrintedBalance(blocks: string[][]): number | null {
  let last: number | null = null
  for (const block of blocks) {
    const first = DATE_LINE_RE.exec(block[0])?.[3]?.trim()
    const lines = first ? [first, ...block.slice(1)] : block.slice(1)
    // Mirror the row parser: only the first amount line after a date counts as a
    // transaction balance; later two-amount lines are detail text. A bare-date line
    // absorbed into the block starts a new transaction, so it re-arms the check.
    let counted = false
    for (const line of lines) {
      if (BARE_DATE_LINE_RE.test(line)) {
        counted = false
        continue
      }
      if (counted) continue
      const parsed = tryParseAnzAmountLine(line)
      if (parsed) {
        last = parsed.balance
        counted = true
      }
    }
  }
  return last
}

/**
 * Parse an ANZ Business Extra Statement. Besides rows it returns the skipped
 * blocks (date + amount), a per-row running-balance check (`balanceMismatch`)
 * and a totals-line comparison (`warnings`).
 *
 * @param text - extracted PDF text
 * @returns rows, period, account number, errors, skipped blocks and warnings
 */
export function parseAnzStatement(text: string): ParseResult {
  const errors: string[] = []

  const periodParse = parsePeriod(text, STATEMENT_PERIOD_RE)
  if (!periodParse.ok) {
    return { rows: [], period: periodParse.period, accountNumber: "", errors: [periodParse.error] }
  }
  const { period, fromYear } = periodParse

  const acctMatch = /Account Number\s+([\d-]+)/.exec(text)
  const accountNumber = acctMatch ? acctMatch[1].replace(/-/g, "") : ""

  const tableStart = text.indexOf("Date Transaction Details")
  const tableEnd = text.indexOf("TOTALS AT END OF PERIOD")
  const tableText = text.slice(
    tableStart !== -1 ? tableStart : 0,
    tableEnd !== -1 ? tableEnd : undefined
  )

  // Guard against silent data truncation on multi-page statements
  if (tableEnd !== -1 && text.lastIndexOf("TOTALS AT END OF PERIOD") !== tableEnd) {
    errors.push("Multiple 'TOTALS AT END OF PERIOD' markers found — only first section imported. Re-import remaining pages separately.")
  }

  const lines = tableText.split("\n").map((l) => l.trim()).filter(Boolean)

  // Group lines into blocks — each block starts with a DD MMM line. The
  // beforeGroup callback also captures the opening balance as a side effect
  // (see makeStatementBeforeGroup).
  const openingBalanceState: OpeningBalanceState = { value: null, captureNext: false }
  const blocks = groupIntoBlocks<string[]>(
    lines,
    (line) => [line],
    (block, line) => block.push(line),
    makeStatementBeforeGroup(openingBalanceState)
  )

  const rows: ParsedRow[] = []
  const yearState: StatementYearState = { currentYear: fromYear, prevMonthNum: null }
  const balanceState: StatementBalanceState = { prevBalance: openingBalanceState.value }

  const skippedBlocks: SkippedBlock[] = []
  for (const block of blocks) {
    const row = parseStatementBlock(block, period, accountNumber, yearState, balanceState, errors)
    if (row) rows.push(row)
    else skippedBlocks.push(describeSkippedBlock(block, yearState.currentYear))
  }

  const warnings: string[] = []
  if (tableEnd !== -1) {
    const totalsWarning = checkStatementTotals(text.slice(tableEnd), rows)
    if (totalsWarning) warnings.push(totalsWarning)
  }

  const statementBalances = {
    opening: signedBalanceString(openingBalanceState.value),
    // The last balance the statement prints, even on a block the parser skipped, so a
    // dropped final row shows up as a reconciliation gap instead of a stale closing figure.
    closing: signedBalanceString(lastPrintedBalance(blocks)),
  }
  return { rows, period, accountNumber, errors, skippedBlocks, warnings, statementBalances }
}

// ANZ "Transaction Report" — a different export from the Business Extra Statement.
// Key differences: mixed-case period with lowercase "to" and full month names,
// "$"-prefixed amounts, NO per-row running balance, descending (newest-first) dates,
// a standalone "blank" token marking the empty Withdrawals/Deposits column (its
// position relative to the amount gives the type), repeated page headers/footers
// inside the data, and a trailing disclaimer block.
const REPORT_PERIOD_RE = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+to\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/i
const MONTH_YEAR_SEPARATOR_RE = /^([A-Z]{3})\s+(\d{4})$/
// Require the leading `$`: real ANZ Transaction Report amount lines are
// always `$`-prefixed. An optional `$` let any description/reference line ending
// in a bare `NN.NN` be locked in as the amount (wrong value + wrong sign), while
// the true `$`-line was swallowed into the details text — no parse error raised.
const REPORT_AMOUNT_RE = new RegExp(String.raw`^(.*?)\s*\$(${AMT})\s*$`)

const REPORT_SKIP_RE = [
  /^Transaction Report/,
  /^CHEQUE ACCOUNT$/,
  /^Date Transaction Details/,
  /^Australia and New Zealand/,
  /^Account Name/,
  /^Branch Number/,
  /Account Number:/,
  /^RECENT/,
  /^\d{6}\s+\d+\s+\$/, // BSB / account number / balance value line
]

function makeReportBankRef(accountNumber: string, date: string, amount: string, description: string, seq: number): string {
  return `ANZTR_${bankRefContentKey(accountNumber, date, amount, description)}_${seq}`
}

export function parseAnzTransactionReport(text: string): ParseResult {
  const errors: string[] = []

  const periodParse = parsePeriod(text, REPORT_PERIOD_RE)
  if (!periodParse.ok) {
    return { rows: [], period: periodParse.period, accountNumber: "", errors: [periodParse.error] }
  }
  const { period, toYear } = periodParse

  // Account number appears either as a per-page "Account Number: 987654321" header
  // (pages 2+) or only in the page-1 "BSB account balance" value line.
  let accountNumber = ""
  const colonMatch = /Account Number:\s*([\d-]+)/.exec(text)
  if (colonMatch) {
    accountNumber = colonMatch[1].replace(/-/g, "")
  } else {
    const valueLine = /^\d{6}\s+(\d+)\s+\$/m.exec(text)
    if (valueLine) accountNumber = valueLine[1]
  }

  // Window to the transaction table: from the first column header to the totals/
  // disclaimer block. Drops the requestor/balance preamble and trailing legalese.
  const tableStart = text.indexOf("Date Transaction Details")
  const totalIdx = text.indexOf("\nTotal $")
  const disclaimerIdx = text.indexOf("Please check your Transaction Report")
  const ends = [totalIdx, disclaimerIdx].filter((i) => i !== -1)
  const tableEnd = ends.length ? Math.min(...ends) : -1
  const tableText = text.slice(
    tableStart !== -1 ? tableStart : 0,
    tableEnd !== -1 ? tableEnd : undefined
  )

  const lines = tableText.split("\n").map((l) => l.trim()).filter(Boolean)

  // Group lines into blocks, each starting with a DD MMM date line. "blank" tokens
  // and continuation lines belong to the current block. Month-year separator lines
  // ("DEC 2025") set the working year — reports are newest-first, so the year can
  // decrease as we read down.
  type Block = { year: number; segs: string[] }
  let currentYear = toYear

  const blocks = groupIntoBlocks<Block>(
    lines,
    (line) => ({ year: currentYear, segs: [line] }),
    (block, line) => block.segs.push(line),
    (line) => {
      const sep = MONTH_YEAR_SEPARATOR_RE.exec(line)
      if (sep && MONTH_MAP[sep[1]]) {
        currentYear = Number.parseInt(sep[2])
        return true
      }
      if (REPORT_SKIP_RE.some((re) => re.test(line))) return true
      return false
    }
  )

  const rows: ParsedRow[] = []
  const seqByKey = new Map<string, number>()
  const skippedBlocks: SkippedBlock[] = []

  for (const block of blocks) {
    const dateMatch = DATE_LINE_RE.exec(block.segs[0])
    if (!dateMatch) continue
    const [, day, month, firstLineRest] = dateMatch
    const date = toIso(day, month, block.year)
    if (date === null) {
      errors.push(`Invalid date in transaction: ${block.segs[0]}`)
      skippedBlocks.push(describeSkippedBlock(block.segs, block.year))
      continue
    }
    // The year-decrement heuristic can mis-assign years from malformed/merged
    // report pages — reject anything outside the statement period rather than
    // silently importing a mis-dated transaction into the wrong FY (
    // matching parseAnzStatement's guard).
    if (!assertWithinPeriod(date, period, block.segs[0], errors)) {
      skippedBlocks.push(describeSkippedBlock(block.segs, block.year))
      continue
    }

    const descLines: string[] = []
    let amountStr: string | null = null
    let type: "INCOME" | "EXPENSE" | null = null
    let sawBlank = false
    let blankCount = 0

    const segs = [firstLineRest.trim(), ...block.segs.slice(1)]
    for (const seg of segs) {
      if (!seg) continue
      if (seg === "blank") {
        sawBlank = true
        blankCount++
        continue
      }
      if (amountStr === null) {
        const m = REPORT_AMOUNT_RE.exec(seg)
        if (m) {
          // Amount before the "blank" marker = Withdrawals column = EXPENSE;
          // amount after "blank" = Deposits column = INCOME.
          amountStr = amountMagnitude(m[2])
          type = sawBlank ? "INCOME" : "EXPENSE"
          if (m[1].trim()) descLines.push(m[1].trim())
          continue
        }
      }
      descLines.push(seg)
    }

    if (amountStr === null || type === null) {
      errors.push(`Could not parse amount for: ${block.segs[0]}`)
      skippedBlocks.push(describeSkippedBlock(block.segs, block.year))
      continue
    }

    const description = descLines[0] ?? ""
    const details = descLines.join(" | ")
    const dedupKey = bankRefContentKey(accountNumber, date, amountStr, description)
    const seq = seqByKey.get(dedupKey) ?? 0
    seqByKey.set(dedupKey, seq + 1)
    const bankRef = makeReportBankRef(accountNumber, date, amountStr, description, seq)

    // The report prints no running balance, so direction comes only from the
    // "blank" column marker. With no marker at all the EXPENSE above is a default,
    // not a reading: flag it so the review forces a manual choice.
    rows.push({ date, description, details, amount: amountStr, type, bankRef, dedupKey, ...(blankCount === 0 && { ambiguousType: true }) })
  }

  return { rows, period, accountNumber, errors, skippedBlocks }
}
