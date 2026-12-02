import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { contentKeyFromBankRef } from "@/lib/anzParser"
import { encrypt } from "@/lib/crypto"
import { getXferAccountId } from "@/lib/xferAccount"
import { XFER_OUT_PREFIX, XFER_WINDOW_MS, xferOutRef } from "@/lib/xferRefs"
import { getCashAccount } from "@/lib/paymentAccounts"
import { toCents } from "@/lib/formatting"
import { hasDuplicateDonorSplit } from "@/lib/bankSplit"
import { assertUnlockedTx, getAccountingLockDate, isDateLocked } from "@/lib/accountingLock"
import { isP2002, isP2034 } from "@/lib/validation"
import { moneyAmountSchema } from "@/lib/actions/transactionValidation"
import { MAX_ACCOUNT_TOKEN_LENGTH, bankRefMaskSegment, unmaskBankRef } from "@/lib/bankRefMask"
import { unsealAccountNumber } from "@/lib/bankAccountToken"
import { BANKREF_HASH_ERROR, BankRefHashError, createBankRefHasher, dedupForms } from "@/lib/bankRefHash"
import { Prisma } from "@/lib/generated/prisma/client"
import { learnFromRows } from "@/lib/bankRules"

// Discriminated result the confirm route maps to a NextResponse. Transport
// concerns (auth/role, per-user rate limit, body-size cap, audit log) stay in the
// route; this module owns the parse → FK/consistency validation → insert
// pipeline so it is unit-testable without a Next request.
export type BankImportResult =
  | { ok: true; imported: number; skipped: number; duplicates: number }
  // A mid-batch DB fault can leave earlier rows already committed (the plain-row
  // createMany and per-row $transactions are not rolled back). `imported`/
  // `duplicates` carry the partial counts so the route can record the real write
  // in the audit log instead of a false "total failure".
  //
  // `code` (+ `rowIndex`, the row's position in the submitted array) is the PII-free
  // identifier of a validation failure; the route audit-logs it instead of `error`,
  // which embeds the bank payee text.
  | {
      ok: false
      status: number
      error: string
      code?: BankImportFailureCode
      rowIndex?: number
      imported?: number
      duplicates?: number
    }

/**
 * User-facing message for an import with rows in the locked period.
 * @param lockDate the accounting lock date
 */
function periodLockedMessage(lockDate: Date): string {
  return `One or more transactions fall in a locked accounting period (on or before ${lockDate.toISOString().slice(0, 10)}). Adjust the lock date or exclude those rows.`
}

/** Thrown inside an import write transaction when its rows fall in a period locked since the pre-check; rolls that write back. */
class ImportPeriodLockedError extends Error {}

/**
 * In-transaction period-lock re-check for one import write (AUD-3-08). Throws
 * ImportPeriodLockedError (rolling the write back) when `date` is locked.
 * @param tx the write's transaction client
 * @param date the earliest date the write inserts
 */
async function assertUnlockedInImport(tx: Prisma.TransactionClient, date: Date): Promise<void> {
  const lockError = await assertUnlockedTx(tx, date, periodLockedMessage)
  if (lockError) throw new ImportPeriodLockedError(lockError)
}

/** Static, PII-free reason codes for a rejected bank import (safe for the audit log). */
type BankImportFailureCode =
  | "INVALID_REQUEST"
  | "SESSION_EXPIRED"
  | "BANKREF_HASH"
  | "PERIOD_LOCKED"
  | "PAYMENT_ACCOUNT_INVALID"
  | "FAMILY_INVALID"
  | "PERSON_INVALID"
  | "PERSON_FAMILY_MISMATCH"
  | "SPLIT_SUM"
  | "DUPLICATE_ALLOCATION"
  | "CATEGORY_MISSING"
  | "CATEGORY_NOT_FOUND"
  | "CATEGORY_INACTIVE"
  | "CATEGORY_TYPE"
  | "DB_ERROR"

// A YYYY-MM-DD string can be shape-valid yet not a real calendar date
// ("2026-02-31"). new Date() would roll it into the next month and post the
// transaction under the wrong accounting period, so verify it round-trips.
function isRealCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

const RowSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  description: z.string().min(1).max(500),
  details: z.string().max(1000).optional(),
  // Shape only here; positivity/bounds are enforced for imported rows in the
  // superRefine below, so a skipped row (never written) with 0.00 cannot reject the batch.
  amount: z.string().min(1, "Amount is required").max(15),
  type: z.enum(["INCOME", "EXPENSE"]),
  bankRef: z.string().min(1).max(200),
  accountId: z.number().int().positive().nullable(),
  skip: z.boolean(),
  // Reviewer un-skipped a row flagged as a duplicate: "import anyway" (AUD-3-14).
  importAnyway: z.boolean().optional(),
  paymentAccountId: z.number().int().positive(),
  familyId: z.number().int().positive().optional().nullable(),
  personId: z.number().int().positive().optional().nullable(),
  fromPettyCash: z.boolean().optional(),
  splits: z
    .array(
      z.object({
        accountId: z.number().int().positive(),
        // Shape only; checked with moneyAmountSchema in the superRefine for non-skipped rows.
        amount: z.string().min(1, "Amount is required").max(15),
        familyId: z.number().int().positive().optional().nullable(),
        personId: z.number().int().positive().optional().nullable(),
      })
    )
    .max(20)
    .optional(),
})
  // Amount rules apply only to rows that will be written.
  .superRefine((r, ctx) => {
    if (r.skip) return
    const res = moneyAmountSchema.safeParse(r.amount)
    if (!res.success) for (const i of res.error.issues) ctx.addIssue({ code: "custom", message: i.message, path: ["amount"] })
    r.splits?.forEach((s, idx) => {
      const sr = moneyAmountSchema.safeParse(s.amount)
      if (!sr.success) for (const i of sr.error.issues) ctx.addIssue({ code: "custom", message: i.message, path: ["splits", idx, "amount"] })
    })
  })
  // Reject impossible calendar dates so they can't be reposted under another
  // period. Shape is already checked by the field regex above.
  .refine((r) => isRealCalendarDate(r.date), { message: "Invalid date", path: ["date"] })
  // A petty-cash row is a bank DEPOSIT that moves cash out of petty cash, so its
  // bank-side leg must be INCOME. Accepting EXPENSE here booked an ANZ expense
  // plus a petty-cash expense instead of the intended income + cash-out pair.
  .refine((r) => !r.fromPettyCash || r.type === "INCOME", {
    message: "Petty-cash deposit rows must be INCOME",
    path: ["type"],
  })

const RowsSchema = z.array(RowSchema).max(1000, "Too many rows (max 1000)")
// `{ rows, accountToken? }` — the token is the sealed account number from the
// parse route, needed to restore masked bankRefs. A bare row array (clients
// that predate masking) is still accepted; its refs carry no mask.
const BodySchema = z.union([
  RowsSchema,
  z.object({
    rows: RowsSchema,
    accountToken: z.string().min(1).max(MAX_ACCOUNT_TOKEN_LENGTH).optional(),
  }),
])

type ConfirmRow = z.infer<typeof RowSchema>

/**
 * Thrown when linking a matched session transfer to a deposit hits the
 * `linkedDepositBankRef` unique index (AUD-3-12). A real fault, never a duplicate row.
 */
class TransferLinkConflictError extends Error {
  /** Builds the error with a message that can't be mistaken for a duplicate-bankRef clash. */
  constructor() {
    super("Petty-cash transfer is already linked to this deposit's bank reference")
    this.name = "TransferLinkConflictError"
  }
}

/**
 * Rebuild the real (full account number) bankRef of every masked row in place,
 * so the refs can be hashed (#459) for dedup/insert. Rows without a mask pass
 * through. Returns false — reject the request — when a masked row arrives
 * without a valid token, or its `*<last4>` doesn't match the sealed number.
 */
function restoreMaskedBankRefs(rows: ConfirmRow[], accountToken: string | undefined): boolean {
  if (!rows.some((r) => bankRefMaskSegment(r.bankRef) !== null)) return true
  const accountNumber = unsealAccountNumber(accountToken)
  if (accountNumber === null) return false
  for (const r of rows) {
    const real = unmaskBankRef(r.bankRef, accountNumber)
    if (real === null) return false
    r.bankRef = real
  }
  return true
}

/**
 * Switch every row's bankRef to the hashed at-rest format (#459) in place —
 * the account number in each ref is read from its own first segment, so this
 * also covers bare-array bodies with no token. Returns a lookup from a
 * (hashed) ref to every form it may already be stored under: itself plus its
 * legacy full-number ref, for dual-format dedup until the backfill has run.
 *
 * @param rows - confirm rows with restored (full-number) refs
 * @returns ref → [ref, legacy ref] (just [ref] when hashing changed nothing or LEGACY_BANKREF_DEDUP is off)
 */
function hashRowBankRefs(rows: ConfirmRow[]): (ref: string) => string[] {
  const hasher = createBankRefHasher()
  const legacyOf = new Map<string, string>()
  for (const r of rows) {
    const hashed = hasher.stored(r.bankRef)
    if (hashed !== r.bankRef) legacyOf.set(hashed, r.bankRef)
    r.bankRef = hashed
  }
  // Legacy-form dedup is controlled solely by LEGACY_BANKREF_DEDUP (see dedupForms).
  // Memoised: isDuplicate and the pair check ask for the same row several times (#514).
  const memo = new Map<string, string[]>()
  return (ref) => {
    let forms = memo.get(ref)
    if (!forms) {
      forms = dedupForms(legacyOf.get(ref) ?? ref, ref)
      memo.set(ref, forms)
    }
    return forms
  }
}

/** Suffix appended to the stored bankRef of a row the reviewer chose to "import anyway". */
const IMPORT_ANYWAY_SUFFIX = "#dup"

/**
 * Give every un-skipped "import anyway" row a distinct stored bankRef (so it can
 * neither collide with the original it duplicates nor be re-imported twice) and
 * return those rows. The suffix lives in the last ref segment, so
 * `contentKeyFromBankRef` still recovers the same content key from them.
 * Applied BEFORE hashing on purpose: the suffixed ref is then hashed and gets its
 * legacy full-number variant like any other ref, so dual-format dedup covers it.
 *
 * @param rows - confirm rows with restored (full-number) refs
 * @returns the suffixed rows, whose hashed refs skip the content-key duplicate check
 */
function suffixImportAnywayRefs(rows: ConfirmRow[]): ConfirmRow[] {
  const forced = rows.filter((r) => !r.skip && r.importAnyway)
  for (const r of forced) r.bankRef = `${r.bankRef}${IMPORT_ANYWAY_SUFFIX}`
  return forced
}

/**
 * Core bank-statement confirm pipeline. `rawBody` is the already-parsed JSON body
 * (`{ rows, accountToken? }`, or a bare row array). Masked bankRefs are restored
 * to their full-number form, then hashed (#459) before any dedup/insert; dedup
 * matches both the hashed and the legacy full-number form.
 * Returns a typed result; never throws for a caller-visible error — a DB fault
 * during a row insert surfaces as { status: 500 } (mirroring the route's prior
 * behaviour), and only unexpected faults propagate.
 */
export async function confirmBankImport(rawBody: unknown): Promise<BankImportResult> {
  const parsed = BodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return { ok: false, status: 400, error: "Invalid request data", code: "INVALID_REQUEST" }
  }

  const body = parsed.data
  const rows = Array.isArray(body) ? body : body.rows
  if (!restoreMaskedBankRefs(rows, Array.isArray(body) ? undefined : body.accountToken)) {
    return { ok: false, status: 400, error: "This statement review has expired. Re-upload the statement and try again.", code: "SESSION_EXPIRED" }
  }
  const forcedRows = suffixImportAnywayRefs(rows)
  let refVariants: (ref: string) => string[]
  try {
    refVariants = hashRowBankRefs(rows)
  } catch (e) {
    if (!(e instanceof BankRefHashError)) throw e
    // Fail closed: never insert unhashed refs, never throw past the result contract.
    return { ok: false, status: 500, error: BANKREF_HASH_ERROR, code: "BANKREF_HASH" }
  }
  const forcedRefs = new Set(forcedRows.map((r) => r.bankRef))
  const toImport = rows.filter((r) => !r.skip)
  const skipped = rows.length - toImport.length

  // Gate: reject the whole import if any row falls in the locked accounting period.
  // Pre-check only: each write transaction below re-checks the lock (AUD-3-08).
  const lockDate = await getAccountingLockDate()
  if (lockDate) {
    const locked = toImport.some((r) => isDateLocked(new Date(r.date), lockDate))
    if (locked) {
      return { ok: false, status: 400, code: "PERIOD_LOCKED", error: periodLockedMessage(lockDate) }
    }
  }

  // Resolve XFER account once if any row is a petty cash transfer.
  // XFER is pre-seeded; getXferAccountId self-heal-creates with a warning if the
  // seed hasn't run. Shared with session transfers so both legs use one account.
  let xferAccountId: number | null = null
  const hasPettyCash = toImport.some((r) => r.fromPettyCash)
  if (hasPettyCash) {
    xferAccountId = await getXferAccountId(prisma)
  }

  // Resolve the CASH-kind account once for the whole batch (mirrors the
  // xferAccountId pattern above) — used both to match a fromPettyCash deposit
  // against an already-recorded session-transfer mirror, and to write the
  // XFER_OUT cash-out leg for a deposit with no matching mirror.
  const cashAccount = hasPettyCash ? await getCashAccount() : null

  // Client-supplied FK (#security checklist): every referenced paymentAccountId
  // must exist and be a BANK-kind account — CASH is reserved for petty-cash
  // ledger mirrors and must never be posted here directly by a bank-statement row.
  const paymentAccountIds = Array.from(
    new Set(toImport.map((r) => r.paymentAccountId).filter((id): id is number => id != null))
  )
  const paymentAccountNameById = new Map<number, string>()
  if (paymentAccountIds.length > 0) {
    const foundAccounts = await prisma.paymentAccount.findMany({
      where: { id: { in: paymentAccountIds } },
      select: { id: true, name: true, kind: true, isActive: true },
    })
    const byId = new Map(foundAccounts.map((a) => [a.id, a]))
    for (const id of paymentAccountIds) {
      const a = byId.get(id)
      // Must exist, be BANK-kind, AND active — posting a statement row to a
      // deactivated account would create new activity on a retired account that
      // both manual create and the import picker refuse, defeating deactivation
      // (mirrors the category isActive guard below).
      if (a?.kind !== "BANK" || !a.isActive) {
        return { ok: false, status: 400, error: "Invalid payment account", code: "PAYMENT_ACCOUNT_INVALID" }
      }
      paymentAccountNameById.set(id, a.name)
    }
  }

  // Validate familyId and personId FK references exist before any inserts.
  // Split rows carry their member link per allocation, so collect from both.
  const familyIds = Array.from(
    new Set(
      toImport.flatMap((r) => [r.familyId, ...(r.splits?.map((s) => s.familyId) ?? [])]).filter(Boolean) as number[]
    )
  )
  const personIds = Array.from(
    new Set(
      toImport.flatMap((r) => [r.personId, ...(r.splits?.map((s) => s.personId) ?? [])]).filter(Boolean) as number[]
    )
  )
  if (familyIds.length > 0) {
    const valid = await prisma.family.findMany({ where: { id: { in: familyIds }, archivedAt: null }, select: { id: true } })
    const validSet = new Set(valid.map((f) => f.id))
    if (familyIds.some((id) => !validSet.has(id))) {
      return { ok: false, status: 400, error: "Invalid family reference", code: "FAMILY_INVALID" }
    }
  }
  // Map each person to its owning family so we can reject a row that pairs a
  // person with a family they don't belong to. A forged confirm payload could
  // otherwise attribute one member's giving under a different family.
  const personFamily = new Map<number, number>()
  if (personIds.length > 0) {
    const valid = await prisma.person.findMany({
      where: { id: { in: personIds }, archivedAt: null },
      select: { id: true, familyId: true },
    })
    const validSet = new Set(valid.map((p) => p.id))
    if (personIds.some((id) => !validSet.has(id))) {
      return { ok: false, status: 400, error: "Invalid person reference", code: "PERSON_INVALID" }
    }
    for (const p of valid) personFamily.set(p.id, p.familyId)
  }

  // Backfill a row/split familyId from the person's own family when a member was
  // picked with no explicit family. Without this the insert writes a
  // personId under familyId=null with isGiving=!!familyId=false — an unlinked
  // giving row that never surfaces in the family's giving history. Only fills
  // when familyId is absent, so the consistency check below still rejects a
  // person paired with the WRONG family rather than silently rewriting it.
  for (const r of toImport) {
    if (r.personId != null && r.familyId == null) {
      r.familyId = personFamily.get(r.personId) ?? null
    }
    for (const s of r.splits ?? []) {
      if (s.personId != null && s.familyId == null) {
        s.familyId = personFamily.get(s.personId) ?? null
      }
    }
  }

  // Each (familyId, personId) pairing — at row level and per split allocation —
  // must be internally consistent: the person must belong to the named family.
  const memberPairs = toImport.flatMap((r) => [
    { familyId: r.familyId, personId: r.personId },
    ...(r.splits?.map((s) => ({ familyId: s.familyId, personId: s.personId })) ?? []),
  ])
  for (const { familyId, personId } of memberPairs) {
    if (personId == null) continue
    if (familyId != null && personFamily.get(personId) !== familyId) {
      return { ok: false, status: 400, error: "Person does not belong to the selected family", code: "PERSON_FAMILY_MISMATCH" }
    }
  }

  // Split rows: allocations must sum exactly to the row total (server must not
  // trust the client total) — reject before any insert. Each allocation is already
  // > 0 via moneyAmountSchema in RowSchema.
  for (const r of toImport) {
    if (r.fromPettyCash || !r.splits?.length) continue
    const sum = r.splits.reduce((t, s) => t + toCents(s.amount), 0)
    if (sum !== toCents(r.amount)) {
      return {
        ok: false,
        status: 400,
        code: "SPLIT_SUM",
        rowIndex: rows.indexOf(r),
        error: `Split amounts for "${r.description}" (${r.date}) must total ${r.amount}`,
      }
    }
    // The same member (or a family-only line plus a person of that family)
    // must not appear twice under the same category — a duplicate giving row,
    // so combine them. Rule shared with the client gate; see bankSplit.ts.
    if (hasDuplicateDonorSplit(r.splits)) {
      return {
        ok: false,
        status: 400,
        code: "DUPLICATE_ALLOCATION",
        rowIndex: rows.indexOf(r),
        error: `"${r.description}" (${r.date}) assigns the same member to more than one allocation in the same category — combine them into a single split`,
      }
    }
  }

  // A plain (non-split, non-petty-cash) row must carry a category. Without one it
  // is excluded from both the plain-row batch and the linked-write loop below, so
  // it would be silently dropped — never written, never counted, breaking the
  // imported+duplicates==toImport.length invariant. Reject it up front.
  for (const r of toImport) {
    if (r.fromPettyCash || r.splits?.length) continue
    if (r.accountId == null) {
      return {
        ok: false,
        status: 400,
        code: "CATEGORY_MISSING",
        rowIndex: rows.indexOf(r),
        error: `"${r.description}" (${r.date}) needs a category before it can be imported`,
      }
    }
  }

  // Validate each category (single accountId, or every split allocation's
  // accountId) exists, is active, and matches the row type (an INCOME row must
  // point to an INCOME account). The petty-cash XFER account is resolved above.
  const acctChecks = toImport
    .filter((r) => !r.fromPettyCash)
    .flatMap((r) =>
      r.splits?.length
        ? r.splits.map((s) => ({ accountId: s.accountId!, type: r.type, label: `"${r.description}" (${r.date})`, rowIndex: rows.indexOf(r) }))
        : r.accountId
          ? [{ accountId: r.accountId, type: r.type, label: `"${r.description}" (${r.date})`, rowIndex: rows.indexOf(r) }]
          : []
    )
  const acctIds = Array.from(new Set(acctChecks.map((c) => c.accountId)))
  if (acctIds.length > 0) {
    const accounts = await prisma.account.findMany({
      where: { id: { in: acctIds } },
      select: { id: true, type: true, isActive: true },
    })
    const acctMap = new Map(accounts.map((a) => [a.id, a]))
    for (const c of acctChecks) {
      const a = acctMap.get(c.accountId)
      if (!a) {
        return { ok: false, status: 400, code: "CATEGORY_NOT_FOUND", rowIndex: c.rowIndex, error: `Invalid category for ${c.label}: the selected category no longer exists` }
      }
      if (!a.isActive) {
        return { ok: false, status: 400, code: "CATEGORY_INACTIVE", rowIndex: c.rowIndex, error: `Invalid category for ${c.label}: the selected category is inactive` }
      }
      if (a.type !== c.type) {
        return {
          ok: false,
          status: 400,
          code: "CATEGORY_TYPE",
          rowIndex: c.rowIndex,
          error: `Invalid category for ${c.label}: this is an ${c.type} transaction but the selected category is ${a.type}`,
        }
      }
    }
  }

  // Dual-format (#459): each row's hashed ref AND its legacy full-number ref.
  const bankRefs = toImport.flatMap((r) => refVariants(r.bankRef))
  const pairRefs = toImport
    .filter((r) => r.fromPettyCash)
    .flatMap((r) => refVariants(r.bankRef).map(xferOutRef))
  const existing = await prisma.transaction.findMany({
    where: { bankRef: { in: [...bankRefs, ...pairRefs] } },
    select: { bankRef: true },
  })
  const existingRefs = new Set(existing.map((t) => t.bankRef))

  // Cross-format duplicate guard: a transaction imported once as a
  // Statement (ANZ_ bankRef, running-balance suffix) and again as a Transaction
  // Report (ANZTR_ bankRef, per-key seq suffix) has two different exact bankRefs,
  // so the exact-ref dedup above never catches it and the amount double-posts.
  // Both formats embed the same account/date/amount/description content key; match
  // on that against rows ALREADY in the DB (a snapshot over the import's date
  // window). We compare only against pre-existing rows — never against other rows
  // in THIS batch — so two genuinely-identical transactions in one file (distinct
  // balance/seq suffixes) are still both imported.
  const importTimes = toImport.map((r) => new Date(r.date).getTime()).filter((n) => !Number.isNaN(n))
  const existingContentKeys = new Set<string>()
  if (importTimes.length > 0) {
    const DAY_MS = 24 * 60 * 60 * 1000
    const priorTxns = await prisma.transaction.findMany({
      where: {
        date: { gte: new Date(Math.min(...importTimes) - DAY_MS), lte: new Date(Math.max(...importTimes) + DAY_MS) },
        bankRef: { not: null },
      },
      select: { bankRef: true, type: true },
    })
    for (const t of priorTxns) {
      const key = t.bankRef ? contentKeyFromBankRef(t.bankRef) : null
      // Key the content-match set by direction too: the lossy content key omits
      // INCOME/EXPENSE, so an opposite-direction transaction with the same
      // account/date/amount/description-prefix was skipped as a false duplicate,
      // silently dropping the legitimate line. Same-direction prefix
      // collisions remain an accepted trade-off of the cross-format dedup.
      if (key) existingContentKeys.add(`${key}|${t.type}`)
    }
  }
  // Stored rows may hold the legacy or the hashed form of a ref/content key
  // until the backfill has run (#459), so check every variant.
  const isDuplicate = (bankRef: string, type: "INCOME" | "EXPENSE"): boolean =>
    refVariants(bankRef).some((ref) => {
      if (existingRefs.has(ref)) return true
      // "Import anyway": the reviewer overrode the lossy content-key match.
      if (forcedRefs.has(bankRef)) return false
      const key = contentKeyFromBankRef(ref)
      return key !== null && existingContentKeys.has(`${key}|${type}`)
    })

  // Session-transfer mirrors a fromPettyCash deposit may duplicate: a
  // custodian who logged the bank deposit as a session transfer already recorded
  // the PETTY_CASH cash-out. Match on cents + date window; each mirror is
  // consumed at most once so two deposits don't both claim one transfer. Safe
  // failure = skip the duplicate cash-out (the transfer already booked it),
  // never a silent double-reduction. Read per row INSIDE the pair's write
  // transaction (see the petty-cash branch below), not from an earlier
  // snapshot (#493). AUD-3-12: a match is also persisted on the transfer
  // (`linkedDepositBankRef`), so a later import's different deposit can't
  // claim the same transfer again.
  const consumedMirrorIds = new Set<number>()
  /**
   * Session-transfer mirrors within ±XFER_WINDOW_MS of `rowTime`, read through `tx`.
   * Skips mirrors whose transfer is already linked to another deposit; one linked
   * to `rowRefs` (this deposit's bankRef forms) stays eligible, so re-importing a
   * deleted deposit re-matches its own transfer instead of booking a second cash-out.
   */
  const readTransferMirrors = (tx: Prisma.TransactionClient, rowTime: number, rowRefs: string[]) =>
    tx.transaction.findMany({
      where: {
        pettyCashTransferId: { not: null },
        pettyCashTransfer: {
          is: { OR: [{ linkedDepositBankRef: null }, { linkedDepositBankRef: { in: rowRefs } }] },
        },
        // Exclude XFER_OUT legs adopted by a picked session transfer — they are
        // another deposit's cash-out, not an independent session-transfer mirror.
        // SQL `NOT startsWith` drops NULL bankRef rows, so allow them explicitly.
        OR: [{ bankRef: null }, { NOT: { bankRef: { startsWith: XFER_OUT_PREFIX } } }],
        paymentAccountId: cashAccount?.id ?? null,
        date: { gte: new Date(rowTime - XFER_WINDOW_MS), lte: new Date(rowTime + XFER_WINDOW_MS) },
      },
      select: {
        id: true,
        amount: true,
        date: true,
        pettyCashTransferId: true,
        pettyCashTransfer: { select: { linkedDepositBankRef: true } },
      },
    })

  let imported = 0
  let duplicates = 0

  // A DB fault after some rows have already committed (createMany / earlier
  // per-row $transactions) — report the partial counts + an actionable message so
  // the operator re-uploads (bankRef dedup skips the already-saved rows) rather
  // than manually re-keying rows already in the books (double-post risk).
  const dbFault = (): BankImportResult => ({
    ok: false,
    status: 500,
    code: "DB_ERROR",
    error:
      imported > 0
        ? `A database error occurred after ${imported} transaction${imported === 1 ? "" : "s"} were already saved. Re-upload the same statement to import the remaining rows — already-saved rows are skipped automatically.`
        : "Failed to save transaction",
    imported,
    duplicates,
  })
  // The lock date moved over these rows after the pre-check (AUD-3-08): the rejected write rolled back,
  // but earlier writes in this import may have committed, so report the partial counts like dbFault.
  const lockedFault = (e: ImportPeriodLockedError): BankImportResult => ({
    ok: false,
    status: 400,
    code: "PERIOD_LOCKED",
    error: imported > 0 ? `${e.message} ${imported} transaction${imported === 1 ? " was" : "s were"} saved before the lock date changed.` : e.message,
    imported,
    duplicates,
  })

  // Plain rows (no splits, not a petty-cash pairing) need no linked write, so
  // batch them into one createMany round trip instead of up to 1000 sequential
  // creates — the pattern pettyCashImport.ts already uses for its bulk
  // inserts. Split and petty-cash-pairing rows below still write per-row since
  // each involves more than one linked Transaction.
  const plainRows = toImport.filter((r) => !r.fromPettyCash && !r.splits?.length && r.accountId)
  const plainInputs: Prisma.TransactionCreateManyInput[] = []
  // Rows that actually reach the insert (not duplicates), for rule learning.
  const learnable: typeof plainRows = []
  for (const row of plainRows) {
    // Dedupe against the DB fetch above and against earlier rows in this same
    // batch (two statement lines can carry the same bankRef) before the insert,
    // since createMany can't report which individual row collided.
    if (isDuplicate(row.bankRef, row.type)) {
      duplicates++
      continue
    }
    existingRefs.add(row.bankRef)
    learnable.push(row)
    plainInputs.push({
      date: new Date(row.date),
      description: encrypt(row.description),
      amount: row.amount,
      type: row.type,
      accountId: row.accountId!,
      paymentAccountId: row.paymentAccountId ?? null,
      isGiving: !!row.familyId,
      familyId: row.familyId ?? null,
      personId: row.personId ?? null,
      bankRef: row.bankRef,
      reconciled: false,
      // row.details is a superset of the just-encrypted description
      // (every parsed statement line, joined) — the same payee/reference PII.
      // Encrypt it too, or the description encryption is defeated by its own
      // plaintext twin sitting right next to it. Callers must safeDecrypt.
      notes: row.details ? encrypt(row.details) : null,
    })
  }
  if (plainInputs.length > 0) {
    // skipDuplicates as a safety net only for a same-instant concurrent import
    // of the same bankRef — the pre-filter above already handles duplicates
    // against the DB and within this batch. A DB fault must surface as a typed
    // 500 like the split/petty-cash loops below, not an unhandled rejection that
    // breaks this module's "never throws for a caller-visible error" contract.
    try {
      // Period-lock re-check in the same transaction as the insert (AUD-3-08), on the earliest row date.
      const earliest = plainInputs.reduce((m, r) => ((r.date as Date) < m ? (r.date as Date) : m), plainInputs[0].date as Date)
      const { count } = await prisma.$transaction(async (tx) => {
        await assertUnlockedInImport(tx, earliest)
        return tx.transaction.createMany({ data: plainInputs, skipDuplicates: true })
      })
      imported += count
      // createMany can't say which rows it skipped; if any were, learn from none of this
      // batch rather than from rows another import may have inserted.
      if (count !== plainInputs.length) learnable.length = 0
      // Any row skipped by skipDuplicates lost a same-instant concurrent-insert
      // race on its bankRef — it is a duplicate, not an import. Attribute the gap
      // to duplicates so imported+duplicates still equals toImport.length;
      // adding plainInputs.length blindly over-reported the imported count.
      duplicates += plainInputs.length - count
    } catch (e: unknown) {
      if (e instanceof ImportPeriodLockedError) return lockedFault(e)
      console.error("Bank import DB error", e instanceof Error ? e.message : String(e))
      return dbFault()
    }
  }

  for (const row of toImport) {
    const hasSplits = !row.fromPettyCash && !!row.splits?.length
    if (!row.fromPettyCash && !hasSplits) continue // handled in the plain-row batch above

    // Split row → one Transaction per allocation. The first keeps the canonical
    // bankRef; the rest are suffixed `#2`, `#3`… to stay unique. Re-import is
    // caught by the canonical ref existing.
    if (hasSplits) {
      if (isDuplicate(row.bankRef, row.type)) {
        duplicates++
        continue
      }
      const splits = row.splits!
      // All allocations for one bank line commit together or not at all — a
      // mid-loop failure must never leave siblings that don't sum to the line.
      const refs = splits.map((_, i) => (i === 0 ? row.bankRef : `${row.bankRef}#${i + 1}`))
      try {
        // Interactive transaction so the period lock is re-checked with the inserts (AUD-3-08).
        await prisma.$transaction(async (tx) => {
          await assertUnlockedInImport(tx, new Date(row.date))
          for (const [i, s] of splits.entries()) {
            await tx.transaction.create({
              data: {
                date: new Date(row.date),
                description: encrypt(row.description),
                amount: s.amount,
                type: row.type,
                accountId: s.accountId!,
                paymentAccountId: row.paymentAccountId ?? null,
                isGiving: !!s.familyId,
                familyId: s.familyId ?? null,
                personId: s.personId ?? null,
                bankRef: refs[i],
                reconciled: false,
                // same PII as the plain-row branch above — encrypt the
                // whole composed string (payee detail + split-index suffix).
                notes: encrypt(`${row.details ? `${row.details} ` : ""}(split ${i + 1}/${splits.length})`),
              },
            })
          }
        })
        refs.forEach((ref) => existingRefs.add(ref))
        // Count one imported bank line, not one per split allocation — a
        // single statement line that fans out into N Transaction rows must still
        // contribute 1 here so imported+duplicates==toImport.length, matching the
        // plain-row and petty-cash-pair branches (both already count per bank
        // line, not per Transaction row written).
        imported++
      } catch (e: unknown) {
        if (e instanceof ImportPeriodLockedError) return lockedFault(e)
        const msg = e instanceof Error ? e.message : String(e)
        if (msg.includes("UniqueConstraintViolation") || msg.includes("Unique constraint")) {
          duplicates++
          continue
        }
        console.error("Bank import DB error", msg)
        return dbFault()
      }
      continue
    }

    if (isDuplicate(row.bankRef, row.type)) {
      duplicates++
      continue
    }

    // Petty-cash transfer: the ANZ INCOME and its paired PETTY_CASH EXPENSE
    // commit together in one $transaction — a mid-pair failure must never
    // record the deposit without its matching cash-out (or vice versa).
    if (row.fromPettyCash) {
      const pairRef = xferOutRef(row.bankRef)
      const destLabel =
        (row.paymentAccountId != null ? paymentAccountNameById.get(row.paymentAccountId) : undefined) ??
        "the selected bank account"
      // If a session transfer already booked this deposit's cash-out, skip the
      // XFER_OUT leg so petty cash isn't reduced twice.
      // The match is persisted on the transfer (AUD-3-12), so each transfer is
      // claimed by at most one deposit across all imports, not just this one.
      // ACCEPTED RISK: matching on cents + ±7-day window can still pair the
      // first deposit with an unrelated, not-yet-claimed session transfer of the
      // same amount, suppressing a legit cash-out leg → petty cash overstated by
      // that amount. Tolerated at this church's volume (same-cent transfers
      // within a week are rare); the correct fix is deposit-slip/reference
      // correlation or an operator-confirm step, out of scope here.
      const rowCents = toCents(row.amount)
      const rowTime = new Date(row.date).getTime()
      const legRefs = refVariants(row.bankRef).map((ref) => xferOutRef(ref))
      const legKnown = legRefs.some((ref) => existingRefs.has(ref))
      const rowRefs = refVariants(row.bankRef)
      /**
       * Writes the deposit and (unless a session transfer already booked it) its
       * XFER_OUT cash-out leg. A matched transfer is linked to this deposit's
       * bankRef in the same transaction (AUD-3-12). Returns the consumed mirror id, if any.
       */
      const writePair = async (tx: Prisma.TransactionClient): Promise<number | null> => {
        const candidates = (await readTransferMirrors(tx, rowTime, rowRefs)).filter(
          (m) =>
            m.pettyCashTransferId != null &&
            m.amount != null &&
            !consumedMirrorIds.has(m.id) &&
            toCents(m.amount) === rowCents &&
            Math.abs(new Date(m.date).getTime() - rowTime) <= XFER_WINDOW_MS
        )
        // Prefer the transfer already linked to this deposit (a re-import after the
        // deposit was deleted): linking a different unlinked transfer to the same
        // bankRef would hit the unique index instead.
        const ownLink = (m: (typeof candidates)[number]) =>
          m.pettyCashTransfer?.linkedDepositBankRef != null && rowRefs.includes(m.pettyCashTransfer.linkedDepositBankRef)
        const mirrorMatch = candidates.find(ownLink) ?? candidates[0]
        // Period-lock re-check before the pair's first insert (AUD-3-08). After the mirror read on
        // purpose: that read, not the advisory lock's wait, fixes this Serializable snapshot (see below).
        await assertUnlockedInImport(tx, new Date(row.date))
        await tx.transaction.create({
          data: {
            date: new Date(row.date),
            description: encrypt(row.description),
            amount: row.amount,
            type: row.type,
            accountId: xferAccountId!,
            paymentAccountId: row.paymentAccountId ?? null,
            // A banking of petty cash is a clearing-account transfer, never a member's gift: drop any
            // auto-matched member so it can't reach the giving summary or statements.
            isGiving: false,
            familyId: null,
            personId: null,
            bankRef: row.bankRef,
            reconciled: false,
            // same PII as the plain-row branch above.
            notes: row.details ? encrypt(row.details) : null,
          },
        })
        if (mirrorMatch?.pettyCashTransferId != null) {
          // Same hashed bankRef the deposit row stores — no new PII at rest.
          try {
            await tx.pettyCashTransfer.update({
              where: { id: mirrorMatch.pettyCashTransferId },
              data: { linkedDepositBankRef: row.bankRef },
            })
          } catch (e: unknown) {
            // A unique clash here is a link conflict, not a duplicate deposit:
            // surface it so the catch below doesn't count the row as a duplicate.
            if (isP2002(e)) throw new TransferLinkConflictError()
            throw e
          }
        }
        // Re-check the XFER_OUT leg through tx: the pre-read set above is from
        // before this transaction, so a retry after a conflict (or a concurrent
        // import of the same line) must not insert a second leg.
        const legExists =
          legKnown || !!(await tx.transaction.findFirst({ where: { bankRef: { in: legRefs } }, select: { id: true } }))
        if (!mirrorMatch && !legExists) {
          await tx.transaction.create({
            data: {
              date: new Date(row.date),
              description: encrypt(`Transfer to ${destLabel}`),
              amount: row.amount,
              type: "EXPENSE",
              accountId: xferAccountId!,
              paymentAccountId: cashAccount?.id ?? null,
              isGiving: false,
              bankRef: pairRef,
              reconciled: false,
            },
          })
        }
        return mirrorMatch?.id ?? null
      }
      // #493: the mirror read and the pair write share one Serializable
      // transaction, and createTransfer is Serializable too. A manual transfer
      // racing this import for the same deposit reads "no XFER_OUT leg" while we
      // read "no mirror" — Postgres SSI sees the read/write cycle and aborts one
      // side, so both cash-outs can't commit. SCOPE: createTransfer's manual-path
      // guard reads unlinked legs across the same ±7-day window (#487 item 1), so
      // this covers a transfer dated any day inside our mirror window, and a
      // transfer entered after this import committed is rejected outright.
      // Chosen over an advisory lock: the
      // lock's SELECT would fix createTransfer's Serializable snapshot BEFORE it
      // waits, so it could still miss our committed leg; and no unique
      // constraint fits (the two rows share only amount + a date window). On a
      // conflict we retry: the fresh attempt sees the committed transfer and
      // skips the leg. createTransfer surfaces its own conflict as "try again".
      const MAX_PAIR_ATTEMPTS = 3
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            const consumed = await prisma.$transaction(writePair, {
              isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            })
            if (consumed !== null) consumedMirrorIds.add(consumed)
            break
          } catch (e: unknown) {
            if (!isP2034(e) || attempt >= MAX_PAIR_ATTEMPTS) throw e
            // Jittered backoff so a racing writer can commit before we re-read.
            await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.random() * 50)) // NOSONAR S9382
          }
        }
        existingRefs.add(row.bankRef)
        existingRefs.add(pairRef)
        imported++
      } catch (e: unknown) {
        if (e instanceof ImportPeriodLockedError) return lockedFault(e)
        if (e instanceof TransferLinkConflictError) {
          console.error("Bank import DB error", e.message)
          return dbFault()
        }
        const msg = e instanceof Error ? e.message : String(e)
        if (msg.includes("UniqueConstraintViolation") || msg.includes("Unique constraint")) {
          duplicates++
          continue
        }
        console.error("Bank import DB error", msg)
        return dbFault()
      }
    }
  }

  // Remember the category/member picked per payee so the next import pre-fills it.
  // Best effort (never throws): the import above has already committed.
  // Awaited: it never rejects, and on a scale-to-zero instance a floating promise can be
  // cut off after the response, silently losing the rules.
  if (imported > 0) await learnFromRows(learnable)

  return { ok: true, imported, skipped, duplicates }
}
