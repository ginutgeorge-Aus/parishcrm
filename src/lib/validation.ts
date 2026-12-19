// Decimal-string pattern for money amounts stored in Decimal(10,2) columns.
// Validated as a string and passed straight to Prisma — never parseFloat,
// which round-trips through binary float and can corrupt precision.
export const MONEY_DECIMAL_RE = /^\d+(\.\d{1,2})?$/

// Same, but allows a leading "-" for fields where a negative amount is valid
// (e.g. an overdrawn account balance).
export const SIGNED_MONEY_DECIMAL_RE = /^-?\d+(\.\d{1,2})?$/

/**
 * True for a well-formed money string with more than 8 integer digits. The Decimal(10,2) columns hold at
 * most 8, as bankParsers/amount.ts caps, so a typo with extra digits would otherwise reach Postgres as an
 * overflow error (a 500). Callers refuse it with a clear "too large" message before any write.
 */
export function isOversizeMoney(s: string): boolean {
  // Drop leading zeros first so "0000000001" (value 1) is not counted as 10 digits.
  return /^-?\d{9,}(\.\d{1,2})?$/.test(s.replace(/^(-?)0+(?=\d)/, "$1"))
}

// Same 2-decimal-place restriction as MONEY_DECIMAL_RE, for money fields that
// arrive already parsed to a JS number rather than a form-data string (e.g.
// DGR receipt lines, JSON-parsed from the "lines" field). Without this,
// a sub-cent line amount could make the PDF/email total (rendered via
// toFixed(2)) diverge from the persisted receipt total.
export function isTwoDecimalMoney(n: number): boolean {
  return Number.isFinite(n) && Number(n.toFixed(2)) === n
}

/**
 * Normalise a typed money string: strips whitespace, well-formed thousands commas and a leading "$"
 * (optionally after a "-"), so "1,000.00", " 1 000.5 " and "$12" become
 * "1000.00", "1000.5" and "12". Does NOT validate: test the result against
 * MONEY_DECIMAL_RE / SIGNED_MONEY_DECIMAL_RE. Never parseFloat the raw text.
 */
export function normaliseMoneyInput(raw: string): string {
  const t = raw.replace(/\s/g, "").replace(/^(-?)\$/, "$1")
  // Strip commas only when they are well-formed thousands separators. Otherwise
  // keep them so the money regex rejects: "1,00" must not silently become 100.
  return /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, "") : t
}

// True if `ymd` (a YYYY-MM-DD string) is a real calendar date — it must
// round-trip through a UTC Date without the day or month rolling over. A regex
// alone accepts impossible dates like 2025-02-30 or 2025-04-31, which JS then
// silently normalises into the next month. Anchored at UTC midnight to
// match the app's date-only storage convention.
export function isRealCalendarDate(ymd: string): boolean {
  if (typeof ymd !== "string") return false
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

// Optimistic-concurrency guard: parses the hidden "updatedAt" form field a page
// round-trips back on every edit form. A missing/malformed value (stale form,
// tampered request) falls back to an unconditional update rather than throwing,
// matching each caller's existing `where: seenAt ? { id, updatedAt: seenAt } : { id }`.
export function parseOptimisticUpdatedAt(formData: FormData): Date | null {
  const seenRaw = formData.get("updatedAt")
  return typeof seenRaw === "string" && seenRaw && !Number.isNaN(Date.parse(seenRaw)) ? new Date(seenRaw) : null
}

/**
 * Parses the hidden "editVersion" form field the event edit forms round-trip (AUD-4-16). Unlike
 * `updatedAt`, this counter is bumped only by edit saves, so background writes (reminder sweep,
 * publish and volunteer-link toggles) cannot make an open form look stale. Missing or malformed
 * (stale form, tampered request) returns null, so each caller keeps its existing fallback.
 * @param formData - Submitted form.
 * @returns The last-seen version, or null.
 */
export function parseOptimisticEditVersion(formData: FormData): number | null {
  const raw = formData.get("editVersion")
  return typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : null
}

// Shared "possible duplicate" check for manually-keyed ledger entries
// (transaction.ts::createTransaction, pettyCashExpense.ts::createExpense):
// candidates are pre-filtered by the caller's own DB query (date/amount/account
// or session), then every listed encrypted field must match the submitted
// plaintext for at least one candidate row (an empty check list matches nothing).
//
// `decrypt` MUST be `safeDecrypt` (@/lib/crypto), not the throwing `decrypt` —
// one corrupt/unrotated-key candidate row would otherwise make the whole check
// throw instead of just failing to match that row.
export function hasEncryptedFieldMatch<T>(
  candidates: T[],
  checks: [keyof T, string][],
  decrypt: (value: string) => string
): boolean {
  // every() over no checks is vacuously true — that would flag every candidate.
  if (checks.length === 0) return false
  return candidates.some((c) =>
    checks.every(([field, expected]) => {
      const v = c[field]
      // Only decrypt an actual string — a null/undefined candidate field must
      // simply not match, never reach decrypt (this is a generic helper; a
      // caller's field may be nullable).
      return typeof v === "string" && decrypt(v) === expected
    }),
  )
}

// Bounds for financial-year / statement year inputs across budget, reconciliation, and DGR receipts.
export const MIN_YEAR = 2000
export const MAX_YEAR = 2100

// Stricter than /^[^\s@]+@[^\s@]+\.[^\s@]+$/, which accepted leading/trailing/
// consecutive dots (".a@x.com", "a..b@x.com", "a@x..com", "a@x.com.") that mail
// servers reject. Requires a dotted domain. Use isValidEmail, which also
// enforces the SMTP length limits.
const EMAIL_REGEX =
  /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/

/** EMAIL_REGEX plus the SMTP limits: 254 characters total, 64 before the @. */
export function isValidEmail(email: string): boolean {
  if (typeof email !== "string") return false
  return email.length <= 254 && email.indexOf("@") <= 64 && EMAIL_REGEX.test(email)
}

// Postgres int4 upper bound — an id above this overflows the column and
// surfaces as a raw P2003/P2025 500 instead of a clean validation error.
// Reject zero/negative/out-of-range ids before they reach Postgres
// (security.md route-param checklist).
export function isValidPgId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 2147483647
}

// cuid-style string ids (e.g. PersonClearance.id): bound the alphabet/length
// before they reach the DB.
export const CUID_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

// Parse a route/query id param. Digits only — "12abc" or "1.5" is rejected
// rather than coerced to 12 / passed through as a float. Null when invalid.
export function parseRouteId(raw: string | null | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null
  const id = Number(raw)
  return isValidPgId(id) ? id : null
}

// Reject a P2002 (unique constraint) error from a Prisma write — used to retry
// once on a concurrent-conflict race (dgrReceipt.ts, membership.ts) rather than
// surfacing an unhandled 500. Like isP2034, also matches the unwrapped
// adapter-pg DriverAdapterError (Postgres 23505) that carries no `code`.
export function isP2002(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const err = e as { code?: string; cause?: { kind?: string } }
  return err.code === "P2002" || err.cause?.kind === "UniqueConstraintViolation"
}

/**
 * Whether `e` is a Prisma P2025 ("record to update/delete not found"), e.g. a conditional `update` whose extra
 * `where` filter no longer matched.
 * @param e the caught value
 */
export function isP2025(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const err = e as { code?: string; cause?: { kind?: string } }
  return err.code === "P2025" || err.cause?.kind === "RecordNotFound"
}

// Reject a P2034 (Serializable transaction conflict) error — surfaced by the
// last-admin recount transactions when a concurrent write aborts the
// isolation level's read. @prisma/adapter-pg sometimes surfaces the same
// Postgres 40001 unwrapped, as a DriverAdapterError with no `code` — match both.
export function isP2034(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const err = e as { code?: string; cause?: { kind?: string } }
  return err.code === "P2034" || err.cause?.kind === "TransactionWriteConflict"
}

/**
 * Match a P2003 (foreign-key constraint) error. Under Serializable, a concurrent insert that references a row being
 * deleted can surface as an FK violation (Postgres 23503) instead of a P2034 serialization failure. Also matches the
 * unwrapped adapter-pg DriverAdapterError that carries no `code`.
 */
export function isP2003(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const err = e as { code?: string; cause?: { kind?: string } }
  return err.code === "P2003" || err.cause?.kind === "ForeignKeyConstraintViolation"
}

/** Shown when a date string is not a real calendar date. Plain text, safe to show publicly. */
export const DATE_MSG = "Enter a valid date"
export const EMAIL_MSG = "Enter a valid email address"
/** Shown when a child gender is missing or not male/female. Plain text, safe to show publicly. */
export const GENDER_MSG = "Select male or female"
