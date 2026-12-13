import "server-only"

/**
 * Stateless, signed form token for public-form bot protection.
 *
 * The public event registration and waitlist forms and the family-update form
 * have no auth (or only a link token) and an in-process IP rate limit
 * (single-replica). This adds a timing trap: the server issues an
 * HMAC-signed timestamp when it renders the form, and the submit handler
 * rejects submissions that arrive implausibly fast (bots) or with a missing /
 * forged / stale token. Combined with the honeypot field in RegistrationForm,
 * it raises the cost of scripted spam without a CAPTCHA or external service.
 *
 * Signed (not just a raw timestamp) so a bot can't fabricate an old timestamp
 * to skip the delay. The signature check itself is stateless (HMAC), so it works
 * across replica restarts. Nonce'd tokens (`issueNoncedFormToken`) add single use:
 * the nonce is recorded in the FormNonce table (see formNonce.ts), so spending it
 * needs the database, not just the HMAC.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { getAuthSecret } from "@/lib/authSecret"

// A human must pick tickets and type name + email — sub-3s submission is a bot.
const MIN_FILL_MS = 3_000
// Forms left open longer than this must be refreshed (token re-issued).
const MAX_AGE_MS = 2 * 60 * 60 * 1000

/**
 * HMAC-sign a form token payload with AUTH_SECRET.
 * @param ts issue timestamp (ms, as a string)
 * @param scope form binding, e.g. `event:<slug>`; "" for unscoped tokens
 * @param nonce single-use nonce; "" for legacy tokens
 * @returns base64url signature
 */
function sign(ts: string, scope: string, nonce = ""): string {
  // NEXTAUTH_SECRET fallback: a half-renamed prod env must never silently
  // fall back to an empty key — an empty HMAC key lets anyone forge a token.
  const secret = getAuthSecret()
  if (!secret) throw new Error("AUTH_SECRET is required to sign form tokens")
  // The scope (e.g. "event:<slug>") is part of the signed payload, so a token
  // minted for one form cannot be replayed on another event or form (#3312).
  // Unscoped tokens sign `ts` alone. Registration requires a nonce'd token, so a registration
  // form rendered before the nonce release must be refreshed once.
  // A nonce'd token signs `ts|nonce|scope`; the nonce can't be swapped or stripped.
  const payload = nonce ? `${ts}|${nonce}|${scope}` : scope ? `${ts}|${scope}` : ts
  return createHmac("sha256", secret).update(payload).digest("base64url")
}

/** How long a form token (and so its nonce) stays valid. */
export const FORM_TOKEN_MAX_AGE_MS = MAX_AGE_MS

/**
 * Issue a token carrying a random single-use nonce (`ts.nonce.sig`). The server
 * must spend the nonce on submit (`spendFormNonce` in formNonce.ts, which inserts into FormNonce):
 * inside the registration transaction in src/lib/eventRegistrationPersist.ts for free events, and
 * in `startEventCheckout` (src/lib/actions/eventCheckout.ts) for paid card checkout, so one
 * rendered form can create at most one registration (#3312 item 2).
 * @param scope binds the token to one form, e.g. `event:<slug>`
 */
export function issueNoncedFormToken(nowMs: number, scope: string): string {
  const ts = String(nowMs)
  const nonce = randomBytes(16).toString("base64url")
  return `${ts}.${nonce}.${sign(ts, scope, nonce)}`
}

/** The nonce inside a token, or null for a legacy `ts.sig` token. Call only after `verifyFormToken` returned "ok". */
export function formTokenNonce(token: string): string | null {
  const parts = token.split(".")
  return parts.length === 3 ? parts[1] : null
}

/**
 * Issue a token stamped with `nowMs` (pass Date.now()). Embed in the form.
 * @param scope binds the token to one form, e.g. `event:<slug>`; the verifier must pass the same value
 */
export function issueFormToken(nowMs: number, scope = ""): string {
  const ts = String(nowMs)
  return `${ts}.${sign(ts, scope)}`
}

export type FormTokenResult = "ok" | "missing" | "bad" | "tooFast" | "expired"

/**
 * Verify a submitted token against `nowMs` (pass Date.now()).
 * @param scope must equal the scope the token was issued with, else "bad"
 * @param opts.requireNonce reject legacy tokens that carry no nonce ("bad")
 */
export function verifyFormToken(token: unknown, nowMs: number, scope = "", opts: { requireNonce?: boolean } = {}): FormTokenResult {
  if (typeof token !== "string" || token.length === 0) return "missing"
  const parts = token.split(".")
  if (parts.length < 2 || parts.length > 3 || parts[0].length === 0) return "bad"
  const nonce = parts.length === 3 ? parts[1] : ""
  if (parts.length === 3 && nonce.length === 0) return "bad"
  if (opts.requireNonce && !nonce) return "bad"
  const ts = parts[0]
  const sig = parts[parts.length - 1]
  const expected = sign(ts, scope, nonce)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return "bad"
  const issued = Number(ts)
  if (!Number.isFinite(issued)) return "bad"
  const age = nowMs - issued
  if (age < MIN_FILL_MS) return "tooFast"
  if (age > MAX_AGE_MS) return "expired"
  return "ok"
}
