import type { JWT } from "next-auth/jwt"
import { prisma } from "@/lib/prisma"
import type { UserRole } from "@/lib/generated/prisma/enums"
import { REMEMBERED_IDLE_MINUTES, REMEMBERED_MAX_DAYS } from "@/lib/sessionWindows"

// Shared by both NextAuth instances: auth.ts (pages, actions, API) and middleware.ts, so the
// first checkpoint also rejects logged-out, deactivated and role-changed sessions (AUD-1-06).

let idleMsCache: { value: number; expires: number } | null = null
/**
 * Cached read of the configurable idle-timeout setting. The per-request jwtCallback consults this on
 * every protected request, so a 60s in-process TTL keeps it from hitting the DB each time (the
 * setting changes a few times a year). Falls back to 60 minutes on any miss/error. Concurrent
 * requests can race to refresh the cache (last write wins); the values are identical, so the worst
 * case is a few redundant reads on expiry.
 * @returns the idle window in milliseconds
 */
async function getIdleMs(): Promise<number> {
  const now = Date.now()
  if (idleMsCache && now < idleMsCache.expires) return idleMsCache.value
  let minutes = 60
  try {
    const s = await prisma.appSetting.findUnique({ where: { key: "SESSION_IDLE_TIMEOUT_MINUTES" } })
    // Only honour a positive value — 0 (or a blank) would zero the idle window
    // and invalidate every non-remembered session on its next request.
    if (s && /^\d+$/.test(s.value)) {
      const parsed = Number.parseInt(s.value, 10)
      if (parsed > 0) minutes = parsed
    }
  } catch {
    // keep the default
  }
  idleMsCache = { value: minutes * 60_000, expires: now + 60_000 }
  return idleMsCache.value
}

/**
 * NextAuth `jwt` callback. At sign-in, stamps role/id + issue/activity timestamps from the freshly
 * authorized user and drops the email claim (keeps PII out of the long-lived token). On every later
 * request, re-queries the user and invalidates the session (returns null) if the account has since
 * been deleted, was logged out / force-invalidated, or has been idle past the configured window.
 * A login lock (`lockedUntil`) is NOT a revocation signal: anonymous bad guesses set it. Otherwise
 * refreshes role + activity timestamp.
 * @param params the current token and, at sign-in only, the authorized user
 * @returns the updated token, or null to end the session
 */
export async function jwtCallback({
  token,
  user,
}: {
  token: JWT
  user?: { id?: string; role?: UserRole; remember?: boolean; deviceTrustGrant?: string }
}): Promise<JWT | null> {
  if (user) {
    token.role = user.role
    token.deviceTrustGrant = user.deviceTrustGrant
    token.id = user.id as string
    token.remember = (user as { remember?: boolean }).remember === true
    const now = Date.now()
    token.loginAt = now
    token.lastActivity = now
    // name stays (the user's own display name, used across the UI); email is
    // only needed server-side and is fetched from the DB there.
    delete token.email
    return token
  }
  if (token.id) {
    // A malformed id parseInt's to NaN, which Prisma rejects with an unhandled
    // validation error that crashes the JWT callback. Kill the session.
    const userId = Number.parseInt(token.id as string, 10)
    if (Number.isNaN(userId)) return null
    const dbUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, sessionsValidFrom: true, archivedAt: true },
    })
    if (!dbUser) return null
    // Kill a live session the instant its user is soft-deleted.
    if (dbUser.archivedAt) return null
    // A logout / forced invalidation sets sessionsValidFrom; any token
    // issued before that instant is dead even though the JWT has not expired.
    // A token minted before this change carries no loginAt — treat that as
    // epoch 0 (always before sessionsValidFrom), so logout still kills it.
    const loginAt = token.loginAt as number | undefined
    if (dbUser.sessionsValidFrom && (loginAt ?? 0) < dbUser.sessionsValidFrom.getTime()) {
      return null
    }
    // Remember-aware session windows.
    // Non-remembered: 4h hard cap from loginAt + DB-configurable idle (default 60min).
    // Remembered: 7-day sliding idle from lastActivity, 30-day absolute cap from loginAt.
    // A token minted before this change has no lastActivity — grandfather it in
    // by stamping now (below) and enforcing from this request onward.
    const now = Date.now()
    const remember = token.remember === true
    // loginAt already declared above for the sessionsValidFrom check — reuse it.
    const lastActivity = token.lastActivity as number | undefined

    if (remember) {
      // 7-day sliding idle: a continuously-used remembered session stays alive;
      // 7 days without activity ends it. A 30-day absolute cap from loginAt stops a
      // stolen cookie used weekly from living forever (AUD-1-08).
      if (now - (loginAt ?? 0) > REMEMBERED_MAX_DAYS * 24 * 60 * 60 * 1000) return null
      if (lastActivity && now - lastActivity > REMEMBERED_IDLE_MINUTES * 60 * 1000) return null
    } else {
      // Non-remembered: 4h hard cap + DB-configurable idle (default 60min).
      const FOUR_HOURS_MS = 4 * 60 * 60 * 1000
      if (now - (loginAt ?? 0) > FOUR_HOURS_MS) return null
      if (lastActivity && now - lastActivity > (await getIdleMs())) return null
    }
    token.lastActivity = now
    token.role = dbUser.role
    // Drop a stale email claim from any token minted before the claim was removed.
    if (token.email) delete token.email
  }
  return token
}
