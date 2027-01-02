// Keyed at-rest form of import bankRefs (#459): account number AND description
// segment. The pure rewrite lives in bankRefMask.ts; this module supplies the
// keyed digests (`hmacBankRefAccount` / `hmacBankRefDesc`, v1-derived blind
// indexes under their own labels, distinct from the draft fingerprint that
// `hmacBankAccount` sends to the browser).
//
// Imports `./cryptoCore` directly (not the `server-only` `@/lib/crypto`) so the
// `scripts/hash-bankref-account.ts` backfill can share it under plain tsx —
// the same carve-out cryptoCore documents for ops scripts. Only server code
// (parse route, confirm pipeline) imports it from the app.
import { hmacBankRefAccount, hmacBankRefDesc } from "./cryptoCore"
import { accountOfStoredBankRef, hashBankRefDescWith, hashBankRefWith, hashContentKeyDescWith, hashContentKeyWith } from "./bankRefMask"
import { XFER_OUT_PREFIX } from "./xferRefs"

/** User-facing message when the at-rest hash key cannot be derived (shared by parse + confirm). */
export const BANKREF_HASH_ERROR = "Bank import is unavailable: the server cannot derive its account-hash key. Contact an administrator."

/** The keyed at-rest digest could not be computed (the v1 blind-index key is unavailable). */
export class BankRefHashError extends Error {
  /** @param cause - the underlying crypto failure */
  constructor(cause: unknown) {
    super("bankRef hash key unavailable", { cause })
    this.name = "BankRefHashError"
  }
}

/**
 * Run a keyed digest, wrapping a key-derivation failure in a typed error so
 * callers can fail closed instead of surfacing an uncaught 500.
 *
 * @param hmac - the keyed digest function
 * @param value - plaintext input
 * @returns hex digest
 * @throws BankRefHashError when the v1 key is unavailable
 */
function keyedDigest(hmac: (v: string) => string, value: string): string {
  try {
    return hmac(value)
  } catch (e) {
    throw new BankRefHashError(e)
  }
}

/** Hashing helpers that derive each digest once (see createBankRefHasher). */
export type BankRefHasher = {
  /** At-rest form of an import bankRef: `accountNumber` and the description hashed. */
  ref(ref: string, accountNumber: string): string
  /** At-rest form of a content key (ParsedRow.dedupKey). */
  key(key: string, accountNumber: string): string
  /** At-rest form of a stored ref (any earlier format), account read from its first segment. */
  stored(ref: string): string
  /** Earlier #459 form (account hashed, description plain) of `ref` — for dedup lookups only. */
  accountRef(ref: string, accountNumber: string): string
  /** Earlier #459 form of a content key — for dedup lookups only. */
  accountKey(key: string, accountNumber: string): string
  /** Earlier #459 form of a stored ref — for dedup lookups only. */
  accountStored(ref: string): string
}

/**
 * A hasher that computes each keyed digest (keyring load + HKDF + HMAC) once per
 * distinct value instead of once per row. Create one per request / script run
 * — it holds the digests only for its own lifetime, never across key changes.
 *
 * @returns the hasher
 */
export function createBankRefHasher(): BankRefHasher {
  const memo = (hmac: (v: string) => string) => {
    const digests = new Map<string, string>()
    return (value: string): string => {
      let digest = digests.get(value)
      if (digest === undefined) {
        digest = keyedDigest(hmac, value)
        digests.set(value, digest)
      }
      return digest
    }
  }
  const digestOf = memo((v) => hmacBankRefAccount(v))
  const descDigestOf = memo((v) => hmacBankRefDesc(v))
  // Lazy digests (#514): a ref/key with nothing to hash is returned untouched
  // without deriving (or failing on) the v1 key.
  const accountRef = (r: string, accountNumber: string) => (accountNumber ? hashBankRefWith(r, accountNumber, () => digestOf(accountNumber)) : r)
  const accountKey = (k: string, accountNumber: string) => (accountNumber ? hashContentKeyWith(k, accountNumber, () => digestOf(accountNumber)) : k)
  const accountStored = (r: string) => {
    const accountNumber = accountOfStoredBankRef(r)
    if (accountNumber === null) return r
    if (r.startsWith(XFER_OUT_PREFIX)) return XFER_OUT_PREFIX + accountRef(r.slice(XFER_OUT_PREFIX.length), accountNumber)
    return accountRef(r, accountNumber)
  }
  const ref = (r: string, accountNumber: string) => hashBankRefDescWith(accountRef(r, accountNumber), descDigestOf)
  const key = (k: string, accountNumber: string) => hashContentKeyDescWith(accountKey(k, accountNumber), descDigestOf)
  const stored = (r: string) => hashBankRefDescWith(accountStored(r), descDigestOf)
  return { ref, key, stored, accountRef, accountKey, accountStored }
}

/**
 * Master switch for multi-format bankRef dedup (#459, #511). While `true`,
 * every dedup lookup also tries the earlier forms (full plaintext, and account
 * hashed with a plaintext description), so rows stored before the
 * `hash-bankref-account` backfill still match; that costs extra `bankRef IN`
 * entries per row.
 *
 * The parse route, confirm `isDuplicate` and the XFER_OUT pair check all build
 * their lookup forms through `dedupForms`, which reads it.
 *
 * Removal steps: once the criterion below holds, delete the flag and the
 * `includeLegacy` / `accountOnly` arguments of `dedupForms` (it returns
 * `[hashed]`), the `account*` hasher methods, the
 * `legacyOf` bookkeeping in `hashRowBankRefs` (bankImportConfirm.ts), the
 * unhashed-key lookup (`hasher.key` legacy form) in the parse route, and update
 * the "legacy dedup switch" tests in bankRefHash.lazy.test.ts.
 *
 * Removal criterion: once `scripts/audit-data-integrity.ts` reports "no
 * plaintext account numbers or descriptions" for Transaction.bankRef on every known
 * deployment (St Mark prod + the public demo) and the self-hosting docs
 * (docs/operations.md, migration step 3) have told self-hosters to run the
 * backfill for at least one release.
 */
export const LEGACY_BANKREF_DEDUP = true

/**
 * The forms a parsed value may be stored under while legacy rows remain: the
 * at-rest form first, then the account-only-hashed one, then the plaintext one
 * (duplicates removed; just the at-rest form when legacy dedup is off). Shared
 * by the parse route and confirm dedup.
 *
 * @param legacy - the full-number ref or content key
 * @param hashed - its at-rest form
 * @param includeLegacy - include the earlier forms; defaults to `LEGACY_BANKREF_DEDUP`
 * @param accountOnly - its account-only-hashed form, if any
 * @returns lookup forms, at-rest first
 */
export function dedupForms(
  legacy: string,
  hashed: string,
  includeLegacy: boolean = LEGACY_BANKREF_DEDUP,
  accountOnly: string = legacy,
): string[] {
  return includeLegacy ? [...new Set([hashed, accountOnly, legacy])] : [hashed]
}
