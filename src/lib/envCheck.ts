import "server-only"
import { currentKeyId } from "@/lib/crypto"
import { isResendConfigured } from "@/lib/mailConfig"
import { schedulerEnabled } from "@/lib/schedulerFlag"
import { isDemoMode } from "@/lib/demoMode"
import { classifyClientIpHeader } from "@/lib/clientIp"
import type { FeatureKey } from "@/lib/features"

const MIN_SECRET_LENGTH = 32
// The sample value in .env.example — public, so never an acceptable secret.
const SECRET_PLACEHOLDER = "generate-with-openssl-rand-base64-32"

/**
 * In production, rejects signing/auth secrets that are the public `.env.example` placeholder or
 * shorter than 32 chars (AUD-1-05). Covers AUTH_SECRET/NEXTAUTH_SECRET always, and CRON_SECRET and
 * SETUP_TOKEN only when set (both are optional). Skipped outside production.
 * @returns one error per weak secret; names the variable, never its value
 */
function checkWeakSecrets(): string[] {
  if (process.env.NODE_ENV !== "production") return []
  const errors: string[] = []
  for (const name of ["AUTH_SECRET", "NEXTAUTH_SECRET", "CRON_SECRET", "SETUP_TOKEN"] as const) {
    const v = process.env[name]
    if (!v) continue
    if (v === SECRET_PLACEHOLDER || v.length < MIN_SECRET_LENGTH) {
      errors.push(`${name} is the example placeholder or shorter than ${MIN_SECRET_LENGTH} characters — generate one with: openssl rand -base64 32`)
    }
  }
  return errors
}

// Either name works at runtime (otp.ts and website-sync.ts carry the same
// fallback), so a half-renamed env boots; finish the rename via.
//
// Both names accepted via fallback (otp.ts, website-sync.ts), but if both are
// set to *different* values they silently disagree — OTP HMAC reads one,
// NextAuth JWT signing the other — so OTPs/sessions break unpredictably during
// a half-finished rename. Fail boot rather than diverge (AUDIT-010).
function checkAuthSecret(): string[] {
  const errors: string[] = [...checkWeakSecrets()]
  if (!process.env.AUTH_SECRET && !process.env.NEXTAUTH_SECRET) {
    errors.push("AUTH_SECRET is not set")
  }
  if (
    process.env.AUTH_SECRET &&
    process.env.NEXTAUTH_SECRET &&
    process.env.AUTH_SECRET !== process.env.NEXTAUTH_SECRET
  ) {
    errors.push("AUTH_SECRET and NEXTAUTH_SECRET are both set but differ — they must be identical")
  }
  return errors
}

// currentKeyId() loads the full keyring: throws when no key is set, the
// current key id has no key, or any key is not 32 bytes.
function checkCryptoKeyring(): string[] {
  try {
    currentKeyId()
    return []
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)]
  }
}

// DISABLE_OTP silently removes the second factor — local dev only, never any
// production build (no override: AUD-7-14 removed the old e2e flag).
function checkDisableOtp(): string[] {
  if (process.env.DISABLE_OTP === "true" && process.env.NODE_ENV === "production") {
    return ["DISABLE_OTP=true is not allowed in production"]
  }
  return []
}

// E2E_MOCK_EMAIL swaps the SMTP transport for an in-memory stub that console.logs
// recipients — must never run in production (AUDIT-005), with no override.
function checkMockEmail(): string[] {
  if (process.env.E2E_MOCK_EMAIL === "true" && process.env.NODE_ENV === "production") {
    return ["E2E_MOCK_EMAIL=true is not allowed in production"]
  }
  return []
}

// OTP emails are login-critical, so mail creds are required unless OTP is
// explicitly disabled (local dev only — never production). Resend replaces Gmail
// when RESEND_API_KEY is set.
function checkMailCreds(): string[] {
  if (process.env.DISABLE_OTP === "true" || isDemoMode()) return []
  const errors: string[] = []
  if (isResendConfigured()) {
    if (!process.env.MAIL_FROM) errors.push("MAIL_FROM is not set (required with RESEND_API_KEY while OTP is enabled)")
    return errors
  }
  if (!process.env.GMAIL_USER) errors.push("GMAIL_USER is not set (required while OTP is enabled, unless RESEND_API_KEY is used)")
  if (!process.env.GMAIL_APP_PASSWORD) errors.push("GMAIL_APP_PASSWORD is not set (required while OTP is enabled, unless RESEND_API_KEY is used)")
  return errors
}

// Event→website sync: if the URL is configured the HMAC secret must be too,
// else website-sync.ts silently no-ops and the church website stops getting
// event updates with no alert. Unset URL = sync disabled = fine.
function checkWebsiteSync(): string[] {
  if (process.env.WEBSITE_SYNC_URL && !process.env.WEBSITE_SYNC_SECRET) {
    return ["WEBSITE_SYNC_SECRET is not set but WEBSITE_SYNC_URL is — event sync would silently no-op"]
  }
  return []
}

// Live demo: outbound integrations must be unconfigurable, not merely unused —
// the demo shares nothing with a real deployment. Fail boot on any of them.
const DEMO_FORBIDDEN_VARS = [
  "GMAIL_USER",
  "GMAIL_APP_PASSWORD",
  "RESEND_API_KEY",
  "WEBSITE_SYNC_URL",
  "WEBSITE_SYNC_SECRET",
  "APPLICATIONINSIGHTS_CONNECTION_STRING",
  "GITHUB_TOKEN",
] as const

function checkDemoMode(): string[] {
  if (!isDemoMode()) return []
  const errors = DEMO_FORBIDDEN_VARS.filter((v) => process.env[v]).map(
    (v) => `${v} must not be set when DEMO_MODE=true`,
  )
  // Allowlist test-mode prefixes: restricted live keys (rk_live_) are live too.
  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (stripeKey && !/^(sk|rk)_test_/.test(stripeKey)) {
    errors.push("STRIPE_SECRET_KEY must be a test key (sk_test_ or rk_test_) when DEMO_MODE=true")
  }
  return errors
}

// Regional config (APP_FY_START_MONTH / APP_TIMEZONE / APP_LOCALE /
// APP_CURRENCY). Importing appConfig runs its module-load validation, which
// throws on a bad value — surface that as a boot error rather than a silent
// mis-format. Unset values default to the AU config and never throw.
function checkAppConfig(): string[] {
  try {
    require("@/lib/appConfig")
    return []
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)]
  }
}

// Boot-time env validation. A missing/invalid required var must crash
// the container at startup — a revision-based host then keeps the previous
// revision serving (free rollback) instead of shipping a silently broken
// deploy (2026-06-06 AUTH_SECRET incident: deploy "succeeded", /api/health
// 200, every login dead).
//
// Called from instrumentation.ts register() — server boot only, never during
// `next build` (no env in the Docker build stage; same trap as/).
export function collectEnvErrors(): string[] {
  const errors: string[] = [...checkAuthSecret()]

  if (!process.env.DATABASE_URL) {
    errors.push("DATABASE_URL is not set")
  }

  // AUTH_URL is load-bearing for password reset links, welcome invites, family-update
  // invites, and Stripe checkout redirect base — a misconfigured value fails
  // silently and mails broken links, same failure class as the 2026-06-06 AUTH_SECRET
  // outage. Fail boot rather than let it drift unnoticed.
  if (!process.env.AUTH_URL) {
    errors.push("AUTH_URL is not set")
  }

  errors.push(
    ...checkCryptoKeyring(),
    ...checkDisableOtp(),
    ...checkMockEmail(),
    ...checkMailCreds(),
    ...checkWebsiteSync(),
    ...checkDemoMode(),
    ...checkAppConfig(),
  )

  return errors
}

/**
 * AUD-2-03: without Turnstile the public event registration and membership forms have only
 * per-IP/per-recipient throttles. Feature-aware, so it needs the enabled set (DB settings), which
 * instrumentation.ts reads at boot. Warning only; production non-demo only.
 * @param enabled features currently on
 * @returns at most one warning naming the exposed public forms; never contains secrets
 */
export function collectTurnstileFeatureWarnings(enabled: ReadonlySet<FeatureKey>): string[] {
  if (process.env.NODE_ENV !== "production" || process.env.DEMO_MODE === "true") return []
  if (process.env.TURNSTILE_SECRET_KEY) return []
  const forms: string[] = []
  if (enabled.has("events")) forms.push("public event registration")
  if (enabled.has("memberships")) forms.push("the public membership form")
  if (forms.length === 0) return []
  return [`TURNSTILE_SECRET_KEY is not set — ${forms.join(" and ")} ${forms.length > 1 ? "have" : "has"} no CAPTCHA; set it (and TURNSTILE_SITE_KEY) to stop bots using the form${forms.length > 1 ? "s" : ""} to send mail and spam`]
}

/**
 * Stripe alerts (duplicate charge, amount mismatch, persist failure) are emailed to the
 * `ownerNotificationEmail` AppSetting and silently dropped when it is empty. The value lives in the
 * DB, so instrumentation.ts reads it at boot and passes it here. Warning only; non-demo only.
 * @param ownerEmail the stored ownerNotificationEmail value, if any
 * @returns at most one warning; never contains the address
 */
export function collectStripeOwnerEmailWarnings(ownerEmail: string | null | undefined): string[] {
  if (isDemoMode() || !process.env.STRIPE_SECRET_KEY?.trim() || ownerEmail?.trim()) return []
  return ["STRIPE_SECRET_KEY is set but the owner notification email is empty — Stripe payment alerts (duplicate charge, amount mismatch, failed registration) are silently dropped; set it in Settings"]
}

// Non-fatal misconfiguration signals — logged once at boot (instrumentation.ts)
// but never crash the container. Use for values that have a safe runtime
// fallback yet usually indicate a deploy mistake.
export function collectEnvWarnings(): string[] {
  const warnings: string[] = []

  // CHURCH_NAME/ADDRESS/ABN fall back to placeholders in getChurchSettings()
  // and print on every official donation receipt. They can also come from the
  // AppSetting table (checked at runtime, not here), so this is a warning, not
  // a hard error — but an all-unset deploy almost certainly issues receipts
  // with the wrong church identity.
  if (!process.env.CHURCH_NAME) {
    warnings.push("CHURCH_NAME is not set — receipts fall back to a placeholder unless the churchName AppSetting is configured")
  }

  // The rate limiter (src/lib/rateLimit.ts) is Postgres-backed and replica-safe, so scaling out
  // no longer degrades it. The in-app scheduler still runs on every replica.
  const replicas = Number(process.env.CONTAINER_APP_REPLICA_COUNT)
  if (Number.isFinite(replicas) && replicas > 1) {
    // The public venue calendar throttle (src/lib/venueCalendarThrottle.ts) is still process-local
    // (middleware cannot import the DB limiter), so each replica grants its own allowance.
    warnings.push(`RATE_LIMIT: the public venue calendar throttle is per-process — with ${replicas} replicas each one allows its own 60 requests/min per IP`)
  }
  if (Number.isFinite(replicas) && replicas > 1 && schedulerEnabled()) {
    warnings.push(`IN_APP_CRON: the in-app scheduler runs on each of the ${replicas} replicas — jobs are idempotent but run ${replicas}× per slot; set IN_APP_CRON=false on all but one replica`)
  }

  // CRON_SECRET gates the scheduled cron endpoints (send-reminders + sweep-checkouts).
  // If it is unset both crons fail-closed (503) at run time, so the PII-retention
  // sweep and event reminder emails silently stop — the exact 2026-08-02 incident
  // class where reminders went unsent for weeks. The routes surface it per
  // run; this adds a boot-time signal too. Warning (not fatal): the app serves fine
  // for users without it, so it must not crash the container.
  // With the in-app scheduler on, CRON_SECRET only guards the manual /api/cron/* triggers.
  if (!process.env.CRON_SECRET && !schedulerEnabled()) {
    warnings.push("CRON_SECRET is not set — the scheduled crons (event reminders + abandoned-checkout PII sweep) are DISABLED and will 503")
  }

  // Turnstile: the server enforces a token whenever the secret is set
  // (src/lib/turnstile.ts), but the widget only renders with the site key. Secret
  // without key = every public registration/membership/feedback submit fails.
  // Warning, not fatal: the rest of the app still serves.
  // Deprecated name read via a variable key so it is not inlined at build time.
  const legacySiteKey = "NEXT_PUBLIC_TURNSTILE_SITE_KEY"
  if (process.env.TURNSTILE_SECRET_KEY && !(process.env.TURNSTILE_SITE_KEY || process.env[legacySiteKey])) {
    warnings.push("TURNSTILE_SECRET_KEY is set but TURNSTILE_SITE_KEY is not set — no CAPTCHA widget renders, so public form submissions will fail verification")
  }

  // CLIENT_IP_HEADER (src/lib/clientIp.ts) silently falls back to rightmost x-forwarded-for when the
  // name is not a legal header token or names a spoofable header (x-forwarded-for, forwarded, ...).
  // Either is a deploy mistake worth surfacing at boot; unrecognised custom names also warn, since a typo or never-sent header silently falls back to the rightmost x-forwarded-for entry (the shared `unknown` bucket only if that is missing or invalid).
  const ipHeader = classifyClientIpHeader(process.env.CLIENT_IP_HEADER)
  switch (ipHeader.kind) {
    case "invalid":
      warnings.push("CLIENT_IP_HEADER is not a valid HTTP header name — it is ignored and the client IP comes from the rightmost x-forwarded-for entry")
      break
    case "spoofable":
      warnings.push(`CLIENT_IP_HEADER "${ipHeader.name}" is a client-controlled or append-list header — it is ignored; leave it unset for rightmost x-forwarded-for, or name a header your proxy overwrites (e.g. cf-connecting-ip)`)
      break
    case "passthrough":
      warnings.push("CLIENT_IP_HEADER names a header some proxies pass through from the client unchanged — make sure your outermost proxy overwrites it, or clients can spoof their IP and dodge rate limits")
      break
    case "custom":
      warnings.push(`CLIENT_IP_HEADER "${ipHeader.name}" is not a known proxy header — check the name is spelled correctly, that your proxy sends it on every request, and that it overwrites any client-supplied value; if it is missing, requests fall back to the rightmost x-forwarded-for entry (or the shared unknown bucket if that is missing or invalid)`)
      break
    case "unset":
    case "cdn":
      break // nothing to flag
    default: {
      // Compile-time exhaustiveness: a new ClientIpHeaderKind must be handled above.
      const _exhaustive: never = ipHeader.kind
      void _exhaustive
    }
  }

  if (process.env.STRIPE_SECRET_KEY?.trim() && !process.env.STRIPE_WEBHOOK_SECRET?.trim()) {
    warnings.push("STRIPE_SECRET_KEY is set but STRIPE_WEBHOOK_SECRET is not — every Stripe webhook delivery will 400, so paid registrations stay unpaid; copy the endpoint's signing secret from the Stripe Dashboard")
  }

  // AUD-4-22: test keys in production: events whose mode disagrees with the key are ignored.
  if (process.env.NODE_ENV === "production" && !isDemoMode() && /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "")) {
    warnings.push("STRIPE_SECRET_KEY is a test key (sk_test_/rk_test_) in production — test-mode Stripe webhook events are ignored in production, so card registrations never complete; use the live key")
  }

  if (isDemoMode()) {
    warnings.push(
      "DEMO_MODE=true — one-click demo logins are enabled and account/settings changes are blocked. This must only ever be the public live demo.",
    )
  }

  return warnings
}

export function assertRequiredEnv(): void {
  const errors = collectEnvErrors()
  if (errors.length > 0) {
    throw new Error(`Startup env validation failed:\n- ${errors.join("\n- ")}`)
  }
}
