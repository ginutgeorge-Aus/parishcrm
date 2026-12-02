import type { ReviewRow } from "@/lib/bankTypes"
import { isImportSource, type ImportSource } from "@/lib/importSources"
import { MAX_ACCOUNT_TOKEN_LENGTH, bankRefMaskSegment, hasUnmaskedAccount } from "@/lib/bankRefMask"

// Bank import review draft, persisted to sessionStorage so per-row
// selections survive a refresh or accidental navigation. Session-scoped
// on purpose — descriptions can contain member names.
// v2: row bankRefs are masked (`*<last4>`) and the sealed `accountToken` is kept
// alongside (#446). v1 drafts held full account numbers in their refs, so they
// are purged on load rather than resumed.
// v3 (#449): every account-number occurrence (FITID, description segment,
// details text) is masked and the account fingerprint is stored; v2 drafts only
// masked the leading segment, so they are purged like v1.
const KEY = "bankImportDraft.v3"
const LEGACY_KEYS = ["bankImportDraft.v1", "bankImportDraft.v2"]
// Tombstones of draft content already imported this session, held as a SET of
// compact content hashes (JSON array). Guards against a posted draft being
// re-offered for confirmation — whether by a plain revisit or by a remounted
// instance whose persistence effect fires just after the import cleared storage
//. Two properties matter (round-5 codex):
//   • Hashes, not full serializations — a 1000-row draft stored verbatim as a
//     second copy could blow the sessionStorage quota and abort cleanup.
//   • A set, not a single value — overlapping in-flight imports (draft A and B)
//     must each stay tombstoned; a singleton would drop the earlier one when the
//     later request resolves, letting a remount re-save the already-posted draft.
const IMPORTED_KEY = "bankImportDraft.imported.v2"
// Bound the tombstone set so a long session with many imports can't grow it
// without limit; the oldest entries fall off. Far above any realistic per-
// session import count.
const MAX_TOMBSTONES = 50

// Compact 32-bit content hash (djb2) rendered base-36. Collisions only risk
// treating one distinct draft as already-imported within a single session —
// negligible for the handful of imports a session sees, and vastly cheaper to
// store than the full serialization.
function hashFingerprint(fingerprint: string): string {
  let h = 5381
  for (let i = 0; i < fingerprint.length; i++) {
    // UTF-16 code units, not code points: stored tombstone hashes depend on it.
    h = ((h << 5) + h) ^ fingerprint.charCodeAt(i) // NOSONAR S7758
  }
  return (h >>> 0).toString(36)
}

function readTombstones(): string[] {
  try {
    const raw = sessionStorage.getItem(IMPORTED_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === "string") : []
  } catch {
    return []
  }
}

function isImported(fingerprint: string): boolean {
  return readTombstones().includes(hashFingerprint(fingerprint))
}

export type BankImportDraft = {
  rows: ReviewRow[]
  period: { from: string; to: string } | null
  paymentAccountId: number | ""
  // Optional: drafts saved before the wizard lack them. Only the last 4
  // digits are kept (all the account map needs); never the full number.
  accountSuffix?: string
  source?: ImportSource
  // Sealed account number from the parse route, sent back on confirm to restore
  // masked bankRefs. Opaque to the client (server-only key). Absent for QIF or
  // a statement with no account number.
  accountToken?: string
  // Keyed HMAC of the account number (#449). Masked refs collide for two
  // accounts sharing their last 4, so re-upload merges require this to match.
  accountFingerprint?: string
}

const FINGERPRINT_RE = /^[0-9a-f]{64}$/

/** True for a well-formed account fingerprint (64 lowercase hex, see hmacBankAccount). */
export function isAccountFingerprint(value: unknown): value is string {
  return typeof value === "string" && FINGERPRINT_RE.test(value)
}

/** Persist the in-progress review (skipped when this exact content was already imported). */
export function saveDraft(draft: BankImportDraft): void {
  try {
    // Never re-persist content already imported this session — a late remount
    // persistence effect would otherwise write the posted review back.
    if (isImported(draftFingerprint(draft))) return
    sessionStorage.setItem(KEY, JSON.stringify(draft))
  } catch {
    // storage full or unavailable — drop the draft silently
  }
}

// Minimal shape check: sessionStorage is user-editable, so a corrupted
// draft must not put wrong-typed fields into client state. Whole draft is
// dropped on any bad row — same recovery as corrupt JSON.
function isValidSplit(s: unknown): boolean {
  if (typeof s !== "object" || s === null) return false
  const line = s as Record<string, unknown>
  return (
    (line.accountId === null || typeof line.accountId === "number") &&
    typeof line.amount === "string" &&
    (line.familyId === null || typeof line.familyId === "number") &&
    (line.personId === null || typeof line.personId === "number")
  )
}

function isValidRow(r: unknown): r is ReviewRow {
  if (typeof r !== "object" || r === null) return false
  const row = r as Record<string, unknown>
  return (
    typeof row.date === "string" &&
    typeof row.description === "string" &&
    typeof row.details === "string" &&
    typeof row.amount === "string" &&
    (row.type === "INCOME" || row.type === "EXPENSE") &&
    typeof row.bankRef === "string" &&
    (row.accountId === null || typeof row.accountId === "number") &&
    (row.familyId === null || typeof row.familyId === "number") &&
    (row.personId === null || typeof row.personId === "number") &&
    typeof row.skip === "boolean" &&
    typeof row.isDuplicate === "boolean" &&
    (row.isPossibleDuplicate === undefined || typeof row.isPossibleDuplicate === "boolean") &&
    typeof row.fromPettyCash === "boolean" &&
    (row.splits === undefined ||
      (Array.isArray(row.splits) && row.splits.every(isValidSplit)))
  )
}

/**
 * True when the draft's refs are safe and confirmable: no ANZ/ANZTR/OFX ref still
 * embeds a raw account number, and masked refs come with a plausible token and
 * an account fingerprint (the re-upload merge guard, #449).
 */
function hasValidMasking(draft: BankImportDraft): boolean {
  if (draft.rows.some((r) => hasUnmaskedAccount(r.bankRef))) return false
  const token = draft.accountToken
  if (token !== undefined && (typeof token !== "string" || token.length === 0 || token.length > MAX_ACCOUNT_TOKEN_LENGTH)) return false
  const masked = draft.rows.some((r) => bankRefMaskSegment(r.bankRef) !== null)
  return !masked || (token !== undefined && isAccountFingerprint(draft.accountFingerprint))
}

/**
 * Restore the pending review draft, or null when there is none or it is
 * corrupt, already imported, or a pre-masking draft (those are discarded).
 */
export function loadDraft(): BankImportDraft | null {
  try {
    // Pre-#449 drafts may embed full account numbers — drop, never resume.
    for (const legacy of LEGACY_KEYS) sessionStorage.removeItem(legacy)
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as BankImportDraft
    if (!Array.isArray(parsed?.rows) || parsed.rows.length === 0) return null
    if (!parsed.rows.every(isValidRow)) return null
    if (parsed.paymentAccountId !== "" && typeof parsed.paymentAccountId !== "number") return null
    // Already imported this session — don't re-offer the posted review.
    // Checked on the normalization-invariant fingerprint so a draft whose
    // category was cleared on restore (deactivated account) still matches its
    // imported tombstone (round-6 codex).
    if (isImported(draftFingerprint(parsed))) return null
    if (parsed.accountSuffix !== undefined && (typeof parsed.accountSuffix !== "string" || !/^\d{4}$/.test(parsed.accountSuffix))) return null
    if (parsed.source !== undefined && !isImportSource(parsed.source)) return null
    if (!hasValidMasking(parsed)) return null
    if (parsed.accountFingerprint !== undefined && !isAccountFingerprint(parsed.accountFingerprint)) return null
    return parsed
  } catch {
    return null
  }
}

// On restore, drop accountIds whose account was since deleted or reclassified
// to the other type — the type-scoped dropdown can't display them, so
// the select would show blank while state kept the stale id.
export function clearMismatchedAccountIds(
  rows: ReviewRow[],
  accounts: { id: number; type: "INCOME" | "EXPENSE" }[]
): ReviewRow[] {
  const typeById = new Map(accounts.map((a) => [a.id, a.type]))
  const stale = (id: number | null, rowType: "INCOME" | "EXPENSE") =>
    id !== null && typeById.get(id) !== rowType
  return rows.map((r) => {
    const next = stale(r.accountId, r.type) ? { ...r, accountId: null } : r
    if (!next.splits) return next
    return {
      ...next,
      splits: next.splits.map((s) =>
        stale(s.accountId, r.type) ? { ...s, accountId: null } : s
      ),
    }
  })
}

/** Drop the stored review draft (and any legacy pre-#449 one). */
export function clearDraft(): void {
  try {
    sessionStorage.removeItem(KEY)
    for (const legacy of LEGACY_KEYS) sessionStorage.removeItem(legacy)
  } catch {
    // ignore
  }
}

// Content fingerprint of a draft. Ownership of a draft is its content, not the
// client instance: a remount that restores the same draft keeps the same
// fingerprint, while any edit of the bank lines or a new upload changes it
//. Row/split `accountId`s are excluded because restore normalizes
// them (an account deactivated between import and the delayed success response
// is cleared by `clearMismatchedAccountIds`) — including them would let the
// normalized copy miss its own imported tombstone (round-6 codex).
export function draftFingerprint(draft: BankImportDraft): string {
  return JSON.stringify({
    rows: draft.rows.map((r) => ({
      ...r,
      accountId: null,
      splits: r.splits?.map((s) => ({ ...s, accountId: null })),
    })),
    period: draft.period,
    paymentAccountId: draft.paymentAccountId,
  })
}

// Mark the exact content that was just imported as consumed for the rest of the
// session, and drop the live draft if it still matches. The tombstone makes the
// clear durable: `loadDraft` skips it on any later revisit and `saveDraft`
// refuses to write it back, so neither a plain revisit nor a remounted
// instance's late persistence effect can re-offer the already-posted review
//. A newer review the operator edited/re-uploaded has a different
// fingerprint, so it is neither tombstoned nor cleared.
export function markImported(fingerprint: string): void {
  try {
    // Drop the live draft FIRST so the successful-import cleanup lands even if
    // the tombstone write below fails under quota pressure (round-5 codex).
    // Compare on the stored draft's fingerprint, not a raw string match — the
    // fingerprint is normalization-invariant, so a draft whose category was
    // cleared on restore still matches what was submitted (round-6 codex).
    const raw = sessionStorage.getItem(KEY)
    if (raw !== null) {
      let storedFingerprint: string | null = null
      try {
        storedFingerprint = draftFingerprint(JSON.parse(raw) as BankImportDraft)
      } catch {
        storedFingerprint = null
      }
      if (storedFingerprint === fingerprint) sessionStorage.removeItem(KEY)
    }
    // Append this content's hash to the tombstone set, keeping earlier imports
    // so overlapping in-flight confirmations don't evict one another.
    const hash = hashFingerprint(fingerprint)
    const tombstones = readTombstones()
    if (!tombstones.includes(hash)) {
      tombstones.push(hash)
      sessionStorage.setItem(IMPORTED_KEY, JSON.stringify(tombstones.slice(-MAX_TOMBSTONES)))
    }
  } catch {
    // ignore
  }
}

/**
 * After a re-upload, carry the user's selections (category, member, skip,
 * cash-transfer flag) onto the freshly parsed rows, matched by bankRef.
 * Parsed fields (description, amount, isDuplicate, …) come from the fresh row.
 * Only merges when both uploads have the same account fingerprint (#449) —
 * masked refs (`*<last4>`) are identical for two accounts sharing their last 4,
 * so a mismatch (or a fingerprint on only one side) starts the review fresh.
 * Both absent (QIF, statements with no account line) keeps the old behaviour.
 */
export function mergeDraftSelections(
  newRows: ReviewRow[],
  prevRows: ReviewRow[],
  accounts: { prevFingerprint?: string; nextFingerprint?: string } = {}
): ReviewRow[] {
  if (prevRows.length === 0) return newRows
  if (accounts.prevFingerprint !== accounts.nextFingerprint) return newRows
  const byRef = new Map(prevRows.map((r) => [r.bankRef, r]))
  return newRows.map((r) => {
    const prev = byRef.get(r.bankRef)
    if (!prev) return r
    return {
      ...r,
      accountId: prev.accountId,
      // restored selections keep their provenance: a manual pick is not a suggestion
      suggested: prev.suggested,
      familyId: prev.familyId,
      personId: prev.personId,
      splits: prev.splits,
      // duplicates flagged by the new upload stay pre-skipped; otherwise the
      // user's skip choice wins
      skip: r.isDuplicate || r.isPossibleDuplicate ? true : prev.skip,
      fromPettyCash: prev.fromPettyCash,
    }
  })
}

/**
 * True when `mergeDraftSelections` skipped rows only because the account
 * fingerprints differ — some fresh row has the same (masked) bankRef as a
 * previous row the user had made a selection on, so without the guard its selections would have carried over.
 * The client shows a notice instead of dropping them silently (#449).
 */
export function selectionsDroppedByAccountGuard(
  newRows: ReviewRow[],
  prevRows: ReviewRow[],
  accounts: { prevFingerprint?: string; nextFingerprint?: string }
): boolean {
  if (accounts.prevFingerprint === accounts.nextFingerprint || prevRows.length === 0) return false
  // Only rows where the user actually chose something count as "dropped".
  const prevRefs = new Set(
    prevRows
      .filter(
        (r) =>
          r.accountId != null ||
          r.familyId != null ||
          r.personId != null ||
          r.skip ||
          r.fromPettyCash ||
          (r.splits?.length ?? 0) > 0
      )
      .map((r) => r.bankRef)
  )
  return newRows.some((r) => prevRefs.has(r.bankRef))
}
