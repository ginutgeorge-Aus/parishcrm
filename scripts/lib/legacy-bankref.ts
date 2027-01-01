import { SENSITIVE_PREFIXES, accountOfStoredBankRef, hasPlaintextDesc } from "../../src/lib/bankRefMask"
import { createBankRefHasher, type BankRefHasher } from "../../src/lib/bankRefHash"
import { XFER_OUT_PREFIX } from "../../src/lib/xferRefs"

// Legacy (plaintext account number or description) Transaction.bankRef detection, shared
// by the `hash-bankref-account` backfill and the `audit-data-integrity` check
// so "what still needs hashing" can never drift between the two.

// Prefixes that can carry an account number come from bankRefMask; QIF carries
// no account number but does carry a description.
const IMPORT_PREFIXES = [...SENSITIVE_PREFIXES, "QIF_"]
/** Stored bankRef prefixes a legacy ref can start with (incl. the paired cash-out leg). */
export const CANDIDATE_PREFIXES = [...IMPORT_PREFIXES, ...IMPORT_PREFIXES.map((p) => `${XFER_OUT_PREFIX}${p}`)]

/** Minimal Transaction delegate surface the scans need (real Prisma or a test fake). */
export type FindManyDelegate = { findMany(args: unknown): Promise<unknown[]> }
type Row = { id: number; bankRef: string | null }

/**
 * The hashed bankRef a stored row should hold, or null when it needs no change
 * (already hashed, petty-cash, manual or null).
 *
 * @param bankRef - the stored value (null for unreferenced rows)
 * @param hasher - per-run hasher (derives each account's digest once); a one-off
 *   caller may omit it. Only legacy refs are hashed, so a database with none never needs the key.
 * @returns the rewritten ref, or null
 */
export function planBankRefRewrite(bankRef: string | null, hasher: BankRefHasher = createBankRefHasher()): string | null {
  if (!bankRef) return null
  const hashed = hasher.stored(bankRef)
  return hashed === bankRef ? null : hashed
}

/**
 * Count Transaction rows whose bankRef still holds a plaintext account number or
 * description (key-free, so no ENCRYPTION_KEY is needed), keyset-paginated over
 * the candidate prefixes. Read-only; never returns refs (they hold PII).
 *
 * @param delegate - Transaction delegate
 * @param batchSize - rows read per page
 * @returns how many legacy rows remain and up to 5 of their ids
 */
export async function countLegacyBankRefs(
  delegate: FindManyDelegate,
  batchSize = 500,
): Promise<{ count: number; sampleIds: number[] }> {
  let count = 0
  const sampleIds: number[] = []
  let lastId = 0
  for (;;) {
    const rows = (await delegate.findMany({
      where: { id: { gt: lastId }, OR: CANDIDATE_PREFIXES.map((p) => ({ bankRef: { startsWith: p } })) },
      orderBy: { id: "asc" },
      take: batchSize,
      select: { id: true, bankRef: true },
    })) as Row[]
    if (rows.length === 0) break
    lastId = rows[rows.length - 1].id
    for (const row of rows) {
      // Key-free predicate: the audit must work without ENCRYPTION_KEY.
      if (row.bankRef === null || (accountOfStoredBankRef(row.bankRef) === null && !hasPlaintextDesc(row.bankRef))) continue
      count++
      if (sampleIds.length < 5) sampleIds.push(row.id)
    }
    if (rows.length < batchSize) break
  }
  return { count, sampleIds }
}

/**
 * Count PettyCashTransfer rows whose linked deposit ref still holds plaintext
 * (key-free, as countLegacyBankRefs), keyset-paginated.
 *
 * @param delegate - PettyCashTransfer delegate
 * @param batchSize - rows read per page
 * @returns how many remain and up to 5 of their ids
 */
export async function countLegacyDepositLinks(
  delegate: FindManyDelegate,
  batchSize = 500,
): Promise<{ count: number; sampleIds: number[] }> {
  let count = 0
  const sampleIds: number[] = []
  let lastId = 0
  for (;;) {
    const rows = (await delegate.findMany({
      where: { id: { gt: lastId }, linkedDepositBankRef: { not: null } },
      orderBy: { id: "asc" },
      take: batchSize,
      select: { id: true, linkedDepositBankRef: true },
    })) as { id: number; linkedDepositBankRef: string }[]
    if (rows.length === 0) break
    lastId = rows[rows.length - 1].id
    for (const r of rows) {
      if (accountOfStoredBankRef(r.linkedDepositBankRef) === null && !hasPlaintextDesc(r.linkedDepositBankRef)) continue
      count++
      if (sampleIds.length < 5) sampleIds.push(r.id)
    }
    if (rows.length < batchSize) break
  }
  return { count, sampleIds }
}
