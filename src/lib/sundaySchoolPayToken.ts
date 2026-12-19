import "server-only"
import { createHmac, timingSafeEqual } from "node:crypto"
import { getAuthSecret } from "@/lib/authSecret"

/**
 * Signed token for the Sunday School payment return pages. The success/cancel URLs carry only this token: the fee and
 * reference are read from the stored registration row, never from the URL, so a parent cannot show or retry a
 * different amount. Same shape as the roster links (`payload.signature`, HMAC-SHA256, purpose-tagged so a token from
 * another helper cannot be replayed here); the key is derived from AUTH_SECRET so no new env var is needed.
 */
const PURPOSE = "ss-pay:v1"
const MAX_TOKEN_LENGTH = 256
/** Return links stay usable for 30 days (a parent may reopen the bank-transfer details later). */
export const PAY_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Matches exactly what {@link issuePayToken} mints; checked before any DB read. */
export const PAY_TOKEN_RE = /^[A-Za-z0-9_-]{1,200}\.[A-Za-z0-9_-]{43}$/

function payKey(): string {
  const base = getAuthSecret()
  if (!base) return ""
  return createHmac("sha256", base).update("sunday-school-pay:v1").digest("hex")
}

function sign(data: string, secret: string): string {
  if (!secret) throw new Error("A secret is required to sign payment tokens")
  return createHmac("sha256", secret).update(data).digest("base64url")
}

/**
 * Mint a token naming one registration.
 * @param registrationId the stored registration
 * @param nowMs current epoch ms (injectable for tests)
 * @returns `payload.signature`
 */
export function issuePayToken(registrationId: number, nowMs: number = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ p: PURPOSE, r: registrationId, e: nowMs + PAY_TOKEN_TTL_MS })).toString("base64url")
  return `${body}.${sign(body, payKey())}`
}

/**
 * Check a token and return the registration id it names, or null for anything not genuine and current (wrong type,
 * shape or signature, wrong purpose, expired, or no secret configured). The signature is checked before parsing.
 * @param token untrusted value from a URL or action argument
 * @param nowMs current epoch ms (injectable for tests)
 */
export function verifyPayToken(token: unknown, nowMs: number = Date.now()): number | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || !PAY_TOKEN_RE.test(token)) return null
  const secret = payKey()
  if (!secret) return null
  const [body, sig] = token.split(".")
  const a = Buffer.from(sig)
  const b = Buffer.from(sign(body, secret))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null) return null
  const { p, r, e } = raw as Record<string, unknown>
  if (p !== PURPOSE || typeof r !== "number" || !Number.isSafeInteger(r) || r < 1) return null
  if (typeof e !== "number" || !Number.isFinite(e) || !Number.isFinite(nowMs) || !(nowMs < e)) return null
  return r
}
