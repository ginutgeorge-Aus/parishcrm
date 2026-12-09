import { config } from "dotenv"

const SAFE_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1", "postgres"]

/**
 * Load `.env.local` then `.env` (neither overrides an already-exported variable), matching Next.js
 * precedence, so every e2e entry point sees the same DATABASE_URL the app will use.
 */
export function loadE2eEnv(): void {
  config({ path: ".env.local", quiet: true })
  config({ path: ".env", quiet: true })
}

/**
 * Refuse any database that is not local or the CI "postgres" service. The e2e suite signs in with
 * the published demo password, bypasses OTP and deletes rows, so it must never touch a shared DB.
 * `ALLOW_E2E_REMOTE_DB=true` is the explicit opt-in for a disposable remote database.
 *
 * @param required when true (scripts that write), an unset DATABASE_URL also throws
 * @returns the validated connection string, or undefined when unset and not required
 */
export function assertSafeDatabaseUrl(required: boolean): string | undefined {
  const url = process.env.DATABASE_URL
  if (!url) {
    if (required) throw new Error("DATABASE_URL is not set; refusing to run e2e database script.")
    return undefined
  }
  const host = new URL(url).hostname
  if (!SAFE_HOSTS.includes(host) && process.env.ALLOW_E2E_REMOTE_DB !== "true") {
    throw new Error(
      `Refusing to run e2e: DATABASE_URL host "${host}" is not localhost, 127.0.0.1 or the "postgres" CI service. ` +
        "Use a throwaway database, or set ALLOW_E2E_REMOTE_DB=true for a disposable one.",
    )
  }
  return url
}
