import { decrypt, hmacEmail, hmacMobile, keyIdOf } from "../../src/lib/cryptoCore"

// Shared by the keyed-digest backfills (bankRef, petty-cash importKey): a run
// with the wrong ENCRYPTION_KEY_V1 would write digests the app can never match.

/** Rows scanned per key-check canary source (blind index, then v1 description). */
const CANARY_SCAN = 100

/** Minimal read delegate (real Prisma or a test fake). */
type Delegate = { findMany(args: unknown): Promise<unknown[]> }

type PersonCanary = { id: number; email: string | null; emailHash: string | null; mobile: string | null; mobileHash: string | null }

/**
 * Blind-index key check: re-hash the oldest Person emails/mobiles that carry a
 * stored emailHash/mobileHash with this run's v1-derived key. Works after
 * rotate-encryption-key (no row need still be v1-encrypted): the value
 * decrypts with whichever key its id names, and the blind index is always
 * keyed on v1 — the same root the bankRef hash uses.
 *
 * @param people - Person delegate
 * @returns "match" when any stored hash recomputes, "mismatch" when values were
 *   checked but none did (wrong v1 key, or the keyring cannot decrypt them),
 *   "none" when no row carries an encrypted value with its hash
 */
async function blindIndexCanary(people: Delegate): Promise<"match" | "mismatch" | "none"> {
  const rows = (await people.findMany({
    where: {
      OR: [
        { email: { startsWith: "enc:" }, emailHash: { not: null } },
        { mobile: { startsWith: "enc:" }, mobileHash: { not: null } },
      ],
    },
    orderBy: { id: "asc" },
    take: CANARY_SCAN,
    select: { id: true, email: true, emailHash: true, mobile: true, mobileHash: true },
  })) as PersonCanary[]
  let checked = 0
  for (const r of rows) {
    const pairs: [string | null, string | null, (v: string) => string][] = [
      [r.email, r.emailHash, hmacEmail],
      [r.mobile, r.mobileHash, hmacMobile],
    ]
    for (const [value, hash, hmac] of pairs) {
      if (!value || !hash || keyIdOf(value) === null) continue
      checked++
      let plain: string
      try {
        plain = decrypt(value)
      } catch {
        continue // undecryptable with this keyring — counts as checked, not matched
      }
      if (hmac(plain) === hash) return "match"
    }
  }
  return checked > 0 ? "mismatch" : "none"
}

/**
 * Refuse to write unless this run's v1 key is the database's. The bankRef hash
 * is keyed on the v1-derived blind-index key, and a wrong key would
 * irreversibly store hashes the app can never reproduce. Primary check: a
 * stored Person emailHash/mobileHash recomputes (see blindIndexCanary). Only
 * when no such row exists, fall back to a v1-encrypted Transaction.description
 * (oldest first) that must decrypt. Neither available → refuse (fail-safe).
 * Errors name row ids only — never a value, hash or key.
 *
 * @param delegate - Transaction delegate
 * @param people - Person delegate
 * @throws when the key does not match or nothing exists to check it against
 */
export async function assertV1KeyMatches(delegate: Delegate, people: Delegate): Promise<void> {
  const blind = await blindIndexCanary(people)
  if (blind === "match") return
  if (blind === "mismatch") {
    throw new Error(
      `Key check failed: no stored Person emailHash/mobileHash (oldest ${CANARY_SCAN} checked) matches its value re-hashed with this run's ENCRYPTION_KEY_V1 — not the app's key. Refusing to --apply.`,
    )
  }
  const rows = (await delegate.findMany({
    where: { description: { startsWith: "enc:" } },
    orderBy: { id: "asc" },
    take: CANARY_SCAN,
    select: { id: true, description: true },
  })) as { id: number; description: string | null }[]
  const canary = rows.find((r) => r.description !== null && keyIdOf(r.description) === "v1")
  if (!canary) {
    throw new Error(
      "Key check failed: no Person emailHash/mobileHash and no v1-encrypted Transaction.description found to verify ENCRYPTION_KEY(_V1) against — refusing to --apply.",
    )
  }
  try {
    decrypt(canary.description!)
  } catch {
    throw new Error(
      `Key check failed: Transaction #${canary.id} does not decrypt with this run's ENCRYPTION_KEY(_V1) — not the app's key. Refusing to --apply.`,
    )
  }
}
