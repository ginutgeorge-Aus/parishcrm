import { DEFAULT_CHURCH_NAME } from "@/lib/settingsConstants"
import { getSettingsSnapshot, invalidateSettingsSnapshot, MAINTENANCE_SETTING_KEY, settingsGeneration } from "@/lib/settingsSnapshot"
import { APP_LOCALE, APP_TIMEZONE } from "@/lib/appConfig"
import { escapeHtml } from "@/lib/escapeHtml"

export type MaintenanceState = {
  enabled: boolean
  backAt: string | null
  message: string | null
}

const DISABLED: MaintenanceState = { enabled: false, backAt: null, message: null }

export function parseMaintenanceValue(value: string | null | undefined): MaintenanceState {
  if (!value) return { ...DISABLED }
  try {
    const p = JSON.parse(value) as Record<string, unknown>
    return {
      enabled: p.enabled === true,
      backAt: typeof p.backAt === "string" ? p.backAt : null,
      message: typeof p.message === "string" ? p.message : null,
    }
  } catch {
    return { ...DISABLED }
  }
}

export function buildMaintenanceState(enabled: boolean, etaMinutes: number, now: Date): MaintenanceState {
  return {
    enabled,
    backAt: enabled ? new Date(now.getTime() + etaMinutes * 60_000).toISOString() : null,
    message: null,
  }
}

export function backAtLabel(backAt: string | null, now: Date): string {
  if (!backAt) return "shortly"
  const t = new Date(backAt)
  if (Number.isNaN(t.getTime()) || t.getTime() <= now.getTime()) return "shortly"
  const time = new Intl.DateTimeFormat(APP_LOCALE, {
    timeZone: APP_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(t)
  // "Australia/Sydney" → "Sydney", "America/New_York" → "New York".
  const city = APP_TIMEZONE.split("/").pop()!.replace(/_/g, " ")
  return `around ${time} (${city})`
}

/** Every bearer-secret-gated cron route (mirrors the cron entries in csp.ts), so none 503s in a deploy window. */
const CRON_BYPASS_PATHS: ReadonlySet<string> = new Set([
  "/api/cron/send-reminders",
  "/api/cron/sweep-checkouts",
  "/api/cron/send-group-messages",
  "/api/cron/send-ss-messages",
  "/api/cron/send-celebrations",
  "/api/cron/error-issues",
  "/api/cron/send-clearance-digest",
])

/**
 * Whether a path is served normally during maintenance mode.
 * @param pathname request pathname
 * @returns true when the path bypasses the maintenance 503
 */
export function isMaintenanceBypassPath(pathname: string): boolean {
  return (
    pathname === "/api/health" ||
    pathname === "/favicon.ico" ||
    pathname.startsWith("/_next/") ||
    // Signature/bearer-secret-gated endpoints, not session auth — isPublicPath
    // (csp.ts) already exempts them from the login redirect for the same
    // reason. A maintenance 503 here risks a lost/delayed Stripe payment
    // confirmation or a missed cron run during a deploy window.
    pathname === "/api/stripe/webhook" ||
    CRON_BYPASS_PATHS.has(pathname)
  )
}

// CHURCH_NAME and the admin-set state message are interpolated into the page below and escaped with the shared
// escapeHtml; without escaping either could inject markup/script into the served HTML (Stored XSS).

export function renderMaintenanceHtml(
  state: MaintenanceState,
  nonce: string,
  now: Date = new Date(),
): string {
  // Maintenance page renders when the DB is down, so it can't read the
  // AppSetting — env-only, but de-branded to the neutral default.
  const church = escapeHtml(process.env.CHURCH_NAME ?? DEFAULT_CHURCH_NAME)
  const line = escapeHtml(
    state.message ?? `We're installing an update — we'll be back ${backAtLabel(state.backAt, now)}.`,
  )
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>${church} — Updating</title>
<style nonce="${nonce}">
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0f1b2d; color:#f4f4f5; }
  .card { max-width:28rem; padding:2.5rem 2rem; text-align:center; }
  h1 { font-size:1.5rem; margin:0 0 .75rem; color:#e5b567; }
  p { font-size:1.05rem; line-height:1.6; margin:.5rem 0; color:#cbd5e1; }
  .small { font-size:.85rem; color:#94a3b8; margin-top:1.5rem; }
</style>
</head>
<body>
  <div class="card">
    <h1>${church}</h1>
    <p>${line}</p>
    <p class="small">This page refreshes automatically.</p>
  </div>
</body>
</html>`
}

/** Minutes past `backAt` after which a still-on maintenance flag is treated as stuck and ignored. */
const MAINTENANCE_EXPIRY_GRACE_MINUTES = 15

/**
 * Whether an enabled state is stale: `backAt` plus the grace has passed, so the deploy
 * that set it most likely failed to switch it off. States without a valid `backAt` never expire.
 * @param state parsed maintenance state
 * @param nowMs current time in epoch ms
 * @returns true when the flag should be treated as off
 */
function isMaintenanceExpired(state: MaintenanceState, nowMs: number): boolean {
  if (!state.enabled || !state.backAt) return false
  const t = new Date(state.backAt).getTime()
  return !Number.isNaN(t) && nowMs > t + MAINTENANCE_EXPIRY_GRACE_MINUTES * 60_000
}

// Last successfully read state. A read failure serves it, so maintenance switched on
// before a migration stays on through a DB blip instead of failing open mid-deploy.
let lastKnown: MaintenanceState | null = null

/**
 * Current maintenance state via the shared 5s settings snapshot (one query
 * with the feature flags). On a read failure it serves the last known state,
 * or fails open (disabled) if there is none: a DB blip must never lock
 * everyone out. The snapshot caches a failure for only 2s, so requests retry
 * soon after.
 */
export async function getMaintenanceState(): Promise<MaintenanceState> {
  const gen = settingsGeneration()
  let state: MaintenanceState
  try {
    state = parseMaintenanceValue((await getSettingsSnapshot())[MAINTENANCE_SETTING_KEY])
    // A flag stuck on after a failed deploy must not lock everyone out indefinitely (AUD-7-03 c).
    if (isMaintenanceExpired(state, Date.now())) state = { ...DISABLED }
  } catch {
    return { ...(lastKnown ?? DISABLED) }
  }
  // A read that started before an invalidation must not overwrite the fallback state.
  if (gen === settingsGeneration()) lastKnown = state
  return { ...state }
}

/** Test hook: drop the cached settings snapshot. */
export function _resetMaintenanceCache(): void {
  lastKnown = null
  invalidateSettingsSnapshot()
}
