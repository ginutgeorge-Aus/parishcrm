/**
 * The HMAC/signing secret: AUTH_SECRET, falling back to NEXTAUTH_SECRET so a half-renamed
 * env never silently changes keys. The single shared lookup: callers decide how to fail when unset.
 * @returns the secret, or undefined when neither is set
 */
export function getAuthSecret(): string | undefined {
  return process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
}
