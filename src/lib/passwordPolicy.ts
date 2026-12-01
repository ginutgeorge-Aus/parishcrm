// Shared password rule. Plain module: "use server" files may only export async functions,
// and scripts (create-admin-user.ts) import it under plain Node.
//
// AUD-1-10: 10–128 characters, upper + lower + digit + symbol, and not a well-known password.
// The minimum and the denylist apply only when a password is SET (setup, admin change, reset,
// create-admin script), so existing shorter passwords keep working until their next change.
// Login/re-verify INPUT is capped separately (PASSWORD_INPUT_MAX_LENGTH) so legacy long
// passwords keep working and an oversized body never reaches bcrypt.

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 128
/** Cap on login/re-verify INPUT only. Above PASSWORD_MAX_LENGTH so a legacy password set before
 *  the 128 cap (reset/create-admin had none) still signs in; it only stops oversized bodies. */
export const PASSWORD_INPUT_MAX_LENGTH = 1024

export const PASSWORD_REGEX = new RegExp(
  `^(?=.*[a-z])(?=.*[A-Z])(?=.*\\d)(?=.*[^A-Za-z\\d]).{${PASSWORD_MIN_LENGTH},${PASSWORD_MAX_LENGTH}}$`,
)
export const PASSWORD_MSG = `Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters and include uppercase, lowercase, number, and special character`
export const PASSWORD_COMMON_MSG = "This password is too common. Choose something less predictable."
/** Short hint for password fields; keep in step with PASSWORD_MSG. */
export const PASSWORD_HINT = `Min ${PASSWORD_MIN_LENGTH} chars with uppercase, lowercase, number, and special character; avoid common passwords`

// Base words of the most-used passwords. A candidate is reduced to its base word (see
// commonBaseWord) before the lookup, so "Password123!", "P@ssw0rd2026" and "!Qwerty12345"
// are all caught while the complexity rule alone would accept them.
const COMMON_BASE_WORDS = new Set([
  "abc", "abcd", "abcde", "abcdef", "abcdefg", "abcdefgh",
  "admin", "administrator", "asdf", "asdfgh", "asdfghjkl", "autumn",
  "baseball", "changeme", "church", "default", "dragon", "football",
  "god", "hello", "iloveyou", "jesus", "letmein", "login", "master",
  "monkey", "parish", "pass", "password", "princess", "qwerty",
  "qwertyuiop", "secret", "shadow", "spring", "summer", "sunshine",
  "superman", "trustno", "welcome", "winter", "zxcvbnm",
])

// Common character swaps, applied only to the inner word after the digit/symbol
// prefix and suffix are trimmed (so "Welcome123" keeps its 1-2-3 out of the word).
const LEET: Record<string, string> = { "@": "a", "4": "a", "3": "e", "1": "i", "!": "i", "0": "o", "$": "s", "5": "s", "7": "t" }

/**
 * Reduces a password to the word an attacker's list would hold: lower-cased, leading and
 * trailing non-letters trimmed, common character swaps undone.
 * @param password the candidate password
 * @returns the normalised base word (may be empty)
 */
function commonBaseWord(password: string): string {
  const trimmed = password.toLowerCase().replace(/^[^a-z]+/, "").replace(/[^a-z]+$/, "")
  return trimmed.replace(/[@4310!$57]/g, (c) => LEET[c] ?? c)
}

/**
 * True when the password is a well-known password dressed up with case, swaps and a number or symbol.
 * @param password the candidate password
 * @returns whether the denylist matches
 */
export function isCommonPassword(password: string): boolean {
  return COMMON_BASE_WORDS.has(commonBaseWord(password))
}

/**
 * Checks a NEW password against the full policy (length, character mix, denylist).
 * Not for login: existing passwords are only held to the input cap (isPasswordInputTooLong).
 * @param password the password being set
 * @returns the user-facing error, or null when the password is acceptable
 */
export function passwordPolicyError(password: string): string | null {
  if (!PASSWORD_REGEX.test(password)) return PASSWORD_MSG
  if (isCommonPassword(password)) return PASSWORD_COMMON_MSG
  return null
}

/**
 * True when a submitted password (login or re-verify) is longer than any valid password can be.
 * Such input is rejected before bcrypt, without touching lockout counters.
 * @param password the submitted password
 * @returns whether it exceeds PASSWORD_INPUT_MAX_LENGTH
 */
export function isPasswordInputTooLong(password: string): boolean {
  return password.length > PASSWORD_INPUT_MAX_LENGTH
}
