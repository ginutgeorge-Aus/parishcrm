// Encryption keyring implementation. App/server code must import this via
// `@/lib/crypto`, which adds the build-time `server-only` guard. Node ops scripts
// (seed, encrypt-* backfills, key rotation) import this module directly because
// `server-only` throws under plain Node/tsx. The runtime browser guard below is
// the defense-in-depth backstop for that direct-import path.
if (typeof window !== "undefined") {
  throw new TypeError("src/lib/crypto-core.ts must never be imported into client/browser code")
}
import { DECRYPTION_ERROR_PLACEHOLDER } from "./decryptionPlaceholder"
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto"

const ALGORITHM = "aes-256-gcm"
const IV_BYTES = 12

// distinguish "our ciphertext" from free text that merely starts with
// `enc:`. Previously keyIdOf()/decrypt() treated ANY string starting with
// `enc:` that split into 4-5 colon segments as ciphertext — no positive marker
// separated it from plaintext. A free-text field (notes, pastoral notes,
// petty-cash payee) a user types starting with `enc:` plus the right colon
// count routed straight into decrypt(), which fails the GCM auth-tag check
// (fails safe — never returns wrong plaintext) but surfaces as a
// "[decryption error]" placeholder for a value that was never encrypted: a
// false-positive corruption signal.
//
// Two positive markers, in priority order:
//   1. The versioned key-id prefix `enc:v<n>:` (5-segment form). This alone
//      proves the value is ours — a human will never type `enc:v1:`. It
//      qualifies EVEN IF the payload segments are later found corrupt, so a
//      bit-flipped ciphertext ( bad-row class) still reaches decrypt()
//      and is surfaced/counted, instead of being silently downgraded to
//      plaintext and hidden from the rotation audit (reviewer).
//   2. Valid base64 across all payload segments. Needed for the legacy
//      unversioned 4-segment form (which has no key-id marker) and for a
//      5-segment value whose key-id segment isn't `v<n>` but whose payload is
//      well-formed (e.g. `enc:v1x:<b64>:<b64>:<b64>` — malformed key id that
//      decrypt() must still reach and reject with "invalid key id",/).
//
// A value that has neither marker (right colon count but a non-`v<n>` key-id
// segment AND a non-base64 payload) is free text → returned/keyed as plaintext.
// Residual false-positive (all-base64 non-versioned segments that are actually
// prose) is the low-likelihood case the original already accepted.
const BASE64_SEGMENT_RE = /^[A-Za-z0-9+/]*={0,2}$/
const KEY_ID_RE = /^v\d+$/

function hasEncryptedShape(value: string): boolean {
  if (!value.startsWith("enc:")) return false
  const parts = value.split(":")
  if (parts.length === 5) {
    // Versioned marker qualifies regardless of payload validity (marker 1);
    // otherwise fall back to the base64 payload signal (marker 2).
    if (KEY_ID_RE.test(parts[1])) return true
    return parts.slice(2).every((s) => BASE64_SEGMENT_RE.test(s))
  }
  if (parts.length === 4) {
    // Legacy unversioned form: no key-id marker, so valid base64 across the
    // three payload segments is the only positive signal.
    return parts.slice(1).every((s) => BASE64_SEGMENT_RE.test(s))
  }
  return false
}

type Keyring = { keys: Map<string, Buffer>; currentId: string }

// Resolved from env once and cached: scanning every env var per encrypt/decrypt made large
// exports and lists slow. A key rotation is an env change plus a process restart, so the cache
// never needs to invalidate in production; tests that change the env call resetKeyringCache().
let cachedKeyring: Keyring | null = null

/** Drops the cached keyring so the next crypto call re-reads the env (tests, key-rotation scripts that swap env in-process). */
export function resetKeyringCache(): void {
  cachedKeyring = null
}

function loadKeyring(): Keyring {
  // Only a fully validated keyring is cached, so a misconfigured env keeps throwing on every call.
  cachedKeyring ??= readKeyringFromEnv()
  return cachedKeyring
}

function readKeyringFromEnv(): Keyring {
  const keys = new Map<string, Buffer>()
  for (const [name, val] of Object.entries(process.env)) {
    const m = /^ENCRYPTION_KEY_(V\d+)$/.exec(name)
    if (m && val) keys.set(m[1].toLowerCase(), Buffer.from(val, "base64"))
  }
  // Back-compat: the single ENCRYPTION_KEY becomes v1 unless V1 is set explicitly.
  const v1FromAlias = !keys.has("v1") && !!process.env.ENCRYPTION_KEY
  if (v1FromAlias) {
    keys.set("v1", Buffer.from(process.env.ENCRYPTION_KEY!, "base64"))
  }
  if (keys.size === 0) throw new Error("ENCRYPTION_KEY env var is not set")
  for (const [id, key] of keys) {
    if (key.byteLength !== 32) {
      throw new Error(
        `Encryption key "${id}" must decode to 32 bytes (got ${key.byteLength}) — generate with: openssl rand -base64 32`
      )
    }
  }
  const currentId = (process.env.ENCRYPTION_KEY_ID ?? "v1").toLowerCase()
  if (!keys.has(currentId)) {
    throw new Error(`No encryption key for current key id "${currentId}"`)
  }
  // once rotated past v1, the v1 key must be supplied explicitly via
  // ENCRYPTION_KEY_V1 — not the implicit ENCRYPTION_KEY alias. Otherwise an
  // operator who deletes the "old" ENCRYPTION_KEY after rotating forward
  // silently orphans any un-rotated v1 ciphertext (the alias is its only
  // source). Failing the boot here forces the documented "promote to an
  // explicit ENCRYPTION_KEY_V1 first" step before retirement is possible.
  if (currentId !== "v1" && v1FromAlias) {
    throw new Error(
      `ENCRYPTION_KEY_ID is "${currentId}" but the v1 key is supplied only via the implicit ` +
        `ENCRYPTION_KEY alias. Promote it to an explicit ENCRYPTION_KEY_V1=<same key> so ` +
        `ENCRYPTION_KEY can be retired without orphaning un-rotated v1 data. See scripts/rotate-encryption-key.ts.`
    )
  }
  return { keys, currentId }
}

export function currentKeyId(): string {
  return loadKeyring().currentId
}

// Key id a stored value was encrypted under: explicit id for 5-segment values,
// "v1" for legacy 4-segment values, null for non-encrypted plaintext (
// including anything that merely LOOKS like ciphertext by colon count but
// whose payload segments aren't valid base64 — see hasEncryptedShape above).
export function keyIdOf(value: string): string | null {
  if (!hasEncryptedShape(value)) return null
  const parts = value.split(":")
  if (parts.length === 5) return parts[1]
  return "v1"
}

export function encrypt(plaintext: string): string {
  const { keys, currentId } = loadKeyring()
  const key = keys.get(currentId)!
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const authTag = cipher.getAuthTag()
  return `enc:${currentId}:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`
}

/**
 * Like `decrypt`, but refuses anything that is not in the encrypted format instead of returning it
 * unchanged. Use for columns that must always hold ciphertext (e.g. `totpSecret`), so a write path
 * that forgot to encrypt fails loudly rather than being silently accepted (AUD-1-13).
 * @param value the stored column value
 * @returns the decrypted plaintext
 * @throws when `value` is not an encrypted blob, or decryption fails
 */
export function decryptStrict(value: string): string {
  if (!hasEncryptedShape(value)) throw new Error("Decryption failed: not an encrypted value")
  return decrypt(value)
}

export function decrypt(value: string): string {
  // not our ciphertext format (no `enc:` prefix, wrong colon count, or
  // a payload segment that isn't valid base64) — treat as plaintext rather
  // than attempting decryption. See hasEncryptedShape's comment above.
  if (!hasEncryptedShape(value)) return value
  const { keys } = loadKeyring()
  const parts = value.split(":")
  let keyId: string
  let ivB64: string
  let authTagB64: string
  let ciphertextB64: string
  if (parts.length === 5) {
    ;[, keyId, ivB64, authTagB64, ciphertextB64] = parts
  } else {
    keyId = "v1"
    ;[, ivB64, authTagB64, ciphertextB64] = parts
  }
  // /: keyId is parsed from attacker-storable ciphertext. Validate its
  // format before the keyring lookup and never echo it in the error — the
  // message propagates to onRequestError logging and would leak the key-
  // versioning scheme. (Legacy 4-segment values set keyId="v1", which matches.)
  if (!/^v\d+$/.test(keyId)) throw new Error("Decryption failed: invalid key id")
  const key = keys.get(keyId)
  if (!key) throw new Error("Decryption failed: unknown key id")
  // authTagLength pins the expected tag size — without it GCM accepts
  // truncated tags, enabling forgery via shortened-tag brute force.
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"), { authTagLength: 16 })
  decipher.setAuthTag(Buffer.from(authTagB64, "base64"))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, "base64")),
    decipher.final(),
  ]).toString("utf8")
}

// Bulk-export placeholder for a value that cannot be decrypted (legacy/corrupt
// ciphertext, wrong/rotated key). Mirrors the receipt/birthday send paths so a
// single bad row degrades to a visible marker instead of 500-ing the whole
// export. Use only on read paths that iterate many rows.
export { DECRYPTION_ERROR_PLACEHOLDER }

export function safeDecrypt(value: string): string {
  try {
    return decrypt(value)
  } catch {
    return DECRYPTION_ERROR_PLACEHOLDER
  }
}

/**
 * Split the decryption-error placeholder out of raw form input. Edit forms
 * pre-fill from `safeDecrypt`, so an unreadable stored value comes back on
 * submit as the placeholder; encrypting and writing it would destroy the
 * (possibly recoverable) ciphertext. Run this BEFORE schema validation (the
 * placeholder would fail email/date format checks) and, after parsing, delete
 * the returned `omitted` keys from the update payload so Prisma leaves those
 * columns untouched. Schema transforms turn an absent key into null, so the
 * post-parse delete is required, not optional.
 * @param raw raw form fields (e.g. `Object.fromEntries(formData)`)
 * @param keys fields that are read via safeDecrypt on the edit form
 * @returns `clean` (raw without placeholder entries) and the `omitted` key names
 */
export function splitDecryptionPlaceholders(
  raw: Record<string, unknown>,
  keys: readonly string[]
): { clean: Record<string, unknown>; omitted: string[] } {
  const clean = { ...raw }
  const omitted: string[] = []
  for (const key of keys) {
    if (clean[key] === DECRYPTION_ERROR_PLACEHOLDER) {
      delete clean[key]
      omitted.push(key)
    }
  }
  return { clean, omitted }
}

/**
 * Encrypt raw bytes for a BYTEA column: UTF-8 bytes of `encrypt(base64)` (the convention
 * shared by TransactionAttachment.data and PersonClearance.document; rotated via BLOB_FIELDS).
 */
export function encryptBytes(bytes: Uint8Array): Buffer<ArrayBuffer> {
  return Buffer.from(encrypt(Buffer.from(bytes).toString("base64")), "utf8")
}

/**
 * Inverse of `encryptBytes`. Strict: throws on a blob that is not an encrypted value (unlike
 * `decrypt`, which passes plaintext through) and on a bad or foreign-key blob, so garbage
 * bytes are never served as if they were the document.
 */
export function decryptBytes(blob: Uint8Array): Buffer<ArrayBuffer> {
  const text = Buffer.from(blob).toString("utf8")
  if (!hasEncryptedShape(text)) throw new Error("Decryption failed: not an encrypted blob")
  return Buffer.from(decrypt(text), "base64")
}

// deterministic blind index over email addresses. Person.email and
// Registration.email are encrypted with a random IV, so they can't be matched
// with a WHERE clause — the person-export previously decrypt-scanned the whole
// registrations table. hmacEmail() gives every email a stable keyed digest
// stored alongside the ciphertext, so equality lookups (registration <-> person)
// become an indexed `WHERE emailHash = ...` with no scan and no creation-order
// dependency.
//
// The HMAC key is HKDF-derived from the v1 encryption key, NOT the current key:
// the blind index must survive key rotation (re-keying it would orphan every
// stored hash), and v1 is the permanent root (encryption.md forbids deleting it
// while any v1 data remains). HKDF with a fixed info label keeps the index key
// domain-separated from the encryption key. CAVEAT: v1 can NOT be retired just
// because rotation reports 0 v1-encrypted rows. emailHash/mobileHash can be
// rebuilt from a new root (the plaintext is recoverable), but stored
// Transaction.bankRef hashes, petty-cash importKey hashes cannot (the account number is gone, see
// scripts/hash-bankref-account.ts) — retiring v1 permanently loses bank-import
// dedup against them and makes imports fail closed.
function blindIndexKey(label: string): Buffer {
  const { keys } = loadKeyring()
  const v1 = keys.get("v1")
  if (!v1) throw new Error(`${label} blind index requires the v1 encryption key`)
  return Buffer.from(hkdfSync("sha256", v1, Buffer.alloc(0), `${label}-blind-index-v1`, 32))
}

/**
 * Derive a purpose-bound 32-byte HMAC key from the v1 encryption key (HKDF,
 * info = `<label>-domain-key-v1`). Distinct from every blind-index key and from
 * the encryption key itself, and stable across key rotation like the blind
 * indexes. Use for signing tokens that must verify with no new env var.
 *
 * ROTATION RULE: the key derives from `ENCRYPTION_KEY_V1` ONLY, never the current
 * key. Rotating to v2+ leaves every signature valid; retiring or changing v1
 * invalidates every token already issued (all printed Sunday School badges stop
 * scanning until reprinted). Never retire v1.
 * @param label domain-separation label, unique per use (e.g. "ss-badge")
 */
export function deriveDomainKey(label: string): Buffer {
  const { keys } = loadKeyring()
  const v1 = keys.get("v1")
  if (!v1) throw new Error(`${label} domain key requires the v1 encryption key`)
  return Buffer.from(hkdfSync("sha256", v1, Buffer.alloc(0), `${label}-domain-key-v1`, 32))
}

export function hmacEmail(email: string): string {
  return createHmac("sha256", blindIndexKey("email")).update(email.trim().toLowerCase()).digest("hex")
}

// blind index over a normalised bank payee string (BankImportRule.keyHash), so the
// rules table never stores payee text. Same v1-rooted, domain-separated key as above.
export function hmacBankPayee(normalised: string): string {
  return createHmac("sha256", blindIndexKey("bank-payee")).update(normalised).digest("hex")
}

/**
 * Canonical local form of a mobile number for the blind index (AUD-1-12). Strips non-digits, then
 * folds an Australian country code (`+61`, `(+61)`, `0061`, or a bare 11-digit `61...`) to the local `0`
 * form, dropping a redundant trunk `0` after the code (`+61 0412...` is the same number as
 * `0412...`). Anything else is hashed as its digits only.
 * @param mobile the number as typed or stored
 * @returns the normalised digit string
 */
function normaliseMobile(mobile: string): string {
  const trimmed = mobile.trim()
  const digits = trimmed.replace(/\D/g, "")
  let rest: string | null = null
  // "+61 ..." and "(+61) ..." both carry a plus before the first digit.
  const hasPlus = /^[^\d]*\+/.test(trimmed)
  if (hasPlus && digits.startsWith("61")) rest = digits.slice(2)
  else if (digits.startsWith("0061")) rest = digits.slice(4)
  else if (digits.length === 11 && digits.startsWith("61")) rest = digits.slice(2)
  if (rest === null) return digits
  return "0" + rest.replace(/^0/, "")
}

// same blind-index pattern as hmacEmail, over mobile numbers — lets
// MembershipApplication.mobile (now encrypted) match Person.mobile (already
// encrypted with a random IV) via an indexed WHERE instead of plaintext
// equality. Domain-separated label keeps it independent of the email index.
export function hmacMobile(mobile: string): string {
  return createHmac("sha256", blindIndexKey("mobile")).update(normaliseMobile(mobile)).digest("hex")
}

/**
 * Canonical form of a suburb for the blind index: Unicode NFC, trimmed,
 * internal whitespace runs collapsed to one space, lower-cased. So
 * "  North   Sydney ", "north sydney" and "NORTH SYDNEY" all hash identically.
 *
 * @param suburb - plaintext suburb as typed or stored
 * @returns the folded form (empty string for a blank suburb)
 */
export function normaliseSuburb(suburb: string): string {
  return suburb.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase()
}

/**
 * Blind index over `Family.suburb` (OSS-39): same v1-derived HMAC pattern as
 * hmacEmail, domain-separated by its own `suburb` label, over the
 * normalised suburb. Lets the families list filter by suburb with an indexed
 * `WHERE suburbHash = ...` instead of decrypting every candidate row.
 * Equality only — it cannot answer substring queries.
 *
 * @param suburb - plaintext suburb
 * @returns 64 lowercase hex characters
 */
export function hmacSuburb(suburb: string): string {
  return createHmac("sha256", blindIndexKey("suburb")).update(normaliseSuburb(suburb)).digest("hex")
}

/**
 * Keyed, deterministic fingerprint of a bank account number (#449) — same
 * v1-derived blind-index pattern as hmacEmail, domain-separated by its own
 * label. Lets the browser tell two accounts apart (e.g. same last 4 digits)
 * without ever holding the number; the key is server-only, so the short,
 * low-entropy account space can't be brute-forced client-side.
 */
export function hmacBankAccount(accountNumber: string): string {
  return createHmac("sha256", blindIndexKey("bank-account")).update(accountNumber).digest("hex")
}

/**
 * Keyed digest of a bank account number for the at-rest `Transaction.bankRef`
 * token (#459). Its own domain-separation label (`bank-ref-at-rest`) keeps it
 * independent of `hmacBankAccount`, whose digest is sent to the browser as the
 * draft fingerprint, so the client-held value reveals nothing about the
 * stored token. Same v1-derived blind-index pattern; same key caveat.
 *
 * @param accountNumber - plaintext account number
 * @returns 64 lowercase hex characters
 */
export function hmacBankRefAccount(accountNumber: string): string {
  return createHmac("sha256", blindIndexKey("bank-ref-at-rest")).update(accountNumber).digest("hex")
}

/**
 * Keyed digest of the description segment of an import `Transaction.bankRef`
 * (own domain label). Deterministic, so exact-ref and content-key dedup hold.
 * Same v1-derived blind-index pattern; same key caveat as hmacBankRefAccount.
 *
 * @param segment - the normalised description segment
 * @returns 64 lowercase hex characters
 */
export function hmacBankRefDesc(segment: string): string {
  return createHmac("sha256", blindIndexKey("bank-ref-desc")).update(segment).digest("hex")
}

/**
 * Keyed digest of the free text (payee/donor/notes) inside a petty-cash
 * `importKey` (own domain label, v1-derived like the other blind indexes).
 *
 * @param text - trimmed, lower-cased text
 * @returns 64 lowercase hex characters
 */
export function hmacPettyCashImportText(text: string): string {
  return createHmac("sha256", blindIndexKey("petty-cash-import")).update(text).digest("hex")
}

function isWeakKey(key: Buffer): boolean {
  // A real 256-bit random key has ~30 distinct byte values; all-zero, single
  // repeated-byte, or short-pattern keys have very few. Threshold kept low to
  // avoid false positives on legitimately random keys.
  return new Set(key).size < 8
}

// Boot-time keyring health check — call ONCE at startup (from
// instrumentation.ts register()), never per encrypt/decrypt. loadKeyring()
// runs on every crypto call, so entropy gating / warnings must not live there.
export function assertKeyringHealthy(): void {
  const { keys, currentId } = loadKeyring()
  // reject low-entropy keys — production only, so dev/test fixtures
  // (fixed-byte keys) and the Jest suite are unaffected. loadKeyring() already
  // enforces the 32-byte length; this adds the entropy floor.
  if (process.env.NODE_ENV === "production") {
    for (const [id, key] of keys) {
      if (isWeakKey(key)) {
        throw new Error(`Encryption key "${id}" has insufficient entropy — generate with: openssl rand -base64 32`)
      }
    }
  }
  // warn once about non-current keys lingering in the keyring (retirement
  // candidates). No hard window — operational reminder only.
  const retirable = [...keys.keys()].filter((id) => id !== currentId)
  if (retirable.length > 0) {
    console.warn(
      `[crypto] keyring holds non-current key id(s) ${retirable.join(", ")} (current: ${currentId}). ` +
        `Once the rotation script reports 0 rows on an old id, retire that key — but NEVER v1: ` +
        `blind indexes (emailHash/mobileHash/suburbHash, Transaction.bankRef account hashes) are keyed on it. See scripts/rotate-encryption-key.ts.`,
    )
  }
}
