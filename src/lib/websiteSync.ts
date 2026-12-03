import "server-only"
// Server-only. Pushes published-event changes to an optional external website
// via an HMAC-signed webhook (contract: docs/event-webhook.md). Off unless
// WEBSITE_SYNC_URL + WEBSITE_SYNC_SECRET are set. Best-effort: callers await it
// (up to the 8s timeout) but a website outage must never break a CRM action.
// Imported only by server actions and Server Components — never reaches the
// client bundle.

import { createHmac, randomUUID } from "node:crypto"
import { logger } from "@/lib/logger"
import { prisma } from "@/lib/prisma"

export type WebsiteEventPayload = {
  crmId: number
  title: string
  description: string | null
  category: string
  kind: string
  date: string | null // ISO 8601, one-off only
  endDate: string | null // ISO 8601
  recurs: string | null // recurring only
  recursLabel: string | null
  startTime: string | null
  location: string | null
  isPublished: boolean
  registerUrl: string | null // CRM public page, set only when the event takes registrations
  imageUrl: string | null
  // Event.updatedAt, ISO 8601 ms precision. Lets the receiver drop a
  // stale snapshot that arrives after a newer one. Receivers skip only
  // strictly-older revisions — equal = same snapshot, re-applied on resync.
  revision: string
}

type EventForSync = {
  id: number
  title: string
  description: string | null
  category: string
  kind: string
  date: Date | null
  endDate: Date | null
  recurs: string | null
  recursLabel: string | null
  startTime: string | null
  location: string | null
  imageUrl: string | null
  isPublished: boolean
  slug: string | null
  ticketTypes: { id: number }[]
  images?: { kind: string }[]
  updatedAt: Date
}

// Columns the website needs. Shared by single-event sync and the resync-all backstop.
const SYNC_SELECT = {
  id: true,
  title: true,
  description: true,
  category: true,
  kind: true,
  date: true,
  endDate: true,
  recurs: true,
  recursLabel: true,
  startTime: true,
  location: true,
  imageUrl: true,
  isPublished: true,
  slug: true,
  ticketTypes: { select: { id: true } },
  images: { select: { kind: true } },
  updatedAt: true,
} as const

/**
 * Maps a CRM event onto the website-sync webhook payload.
 *
 * @param event - the event plus its ticket-type ids (see `EventForSync` select shape).
 * @returns the `WebsiteEventPayload` posted to the webhook receiver.
 *
 * `registerUrl` is set to `<base>/e/<slug>` only when the event has a slug, at least
 * one ticket type AND a resolvable base URL; otherwise it is `null` (no slug = no
 * public page; no tickets = nothing to register for; no base URL = can't build an
 * absolute link).
 *
 * Base URL reads `AUTH_URL` first (local dev), then `NEXTAUTH_URL` (prod Container
 * App inline env). Reading only `AUTH_URL` previously left `registerUrl` null in
 * production.
 */
export function buildEventPayload(event: EventForSync): WebsiteEventPayload {
  // Prod sets NEXTAUTH_URL (Container App inline env); local dev sets AUTH_URL.
  // Accept either — reading only AUTH_URL left registerUrl null in production.
  const base = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || "").replace(/\/$/, "")
  if (event.ticketTypes.length > 0 && !base) {
    logger.warn("[website-sync] AUTH_URL/NEXTAUTH_URL unset — registerUrl will be null", { eventId: event.id })
  }
  const registerUrl = event.slug && event.ticketTypes.length > 0 && base ? `${base}/e/${event.slug}` : null
  return {
    crmId: event.id,
    title: event.title,
    description: event.description,
    category: event.category,
    kind: event.kind,
    date: event.date ? event.date.toISOString() : null,
    endDate: event.endDate ? event.endDate.toISOString() : null,
    recurs: event.recurs,
    recursLabel: event.recursLabel,
    startTime: event.startTime,
    location: event.location,
    isPublished: event.isPublished,
    registerUrl,
    // Pasted imageUrl wins; otherwise fall back to the uploaded-banner serve
    // route (Task 2) when one exists and a base URL is resolvable.
    imageUrl:
      event.imageUrl ||
      (base && event.slug && event.images?.some((i) => i.kind === "BANNER")
        ? `${base}/api/events/${event.slug}/image/banner`
        : null),
    revision: toRevision(event.updatedAt),
  }
}

// HMAC-SHA256 over `${timestamp}.${body}` (timestamp binds the signature to a moment,
// letting the receiver reject replays). Hex digest. Receivers must recompute it byte-for-byte.
//
// Receiver contract (enforced by the receiving website — NOT here;
// the sender cannot reject its own replays). The endpoint MUST:
//   1. reject requests where abs(time() - X-Sync-Timestamp) > 300s ( replay window), and
//   2. drop any `nonce` (in the signed body) it has already processed within that window
//      ( replay / idempotency) — without (2), a payload captured inside the
//      300s window still replays, and infra-level retries can double-apply.
export function signBody(timestamp: string, body: string, secret: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")
}

// Reject non-canonical IPv4 literal encodings that resolve to an IP but slip
// past the dotted-quad range check: bare integer (2130706433 = 127.0.0.1),
// hex (0x7f000001 / 0x7f.0.0.1), octal-octet (0177.0.0.1 — Number() misparses
// "0177" as 177 while the resolver reads octal 127), and short-dotted (127.1).
// A legitimate target is a DNS name or a canonical dotted-quad; the latter still
// runs through the private-range check.
function isNonCanonicalNumericHost(host: string): boolean {
  const parts = host.split(".")
  const looksNumericIp = /^0x/.test(host) || parts.every((p) => /^\d+$/.test(p))
  if (!looksNumericIp) return false
  const canonicalV4 =
    parts.length === 4 &&
    parts.every((p) => /^\d+$/.test(p) && (p === "0" || !p.startsWith("0")) && Number(p) <= 255)
  return !canonicalV4
}

function isPrivateOrReservedV4(host: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (!v4) return false
  const a = Number(v4[1])
  const b = Number(v4[2])
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    // CGNAT 100.64.0.0/10 — also used by overlay VPNs (e.g. Tailscale), so a
    // 100.x sync URL must not reach an internal VPN node.
    (a === 100 && b >= 64 && b <= 127) ||
    // Benchmarking range 198.18.0.0/15.
    (a === 198 && (b === 18 || b === 19))
  )
}

// SSRF guard: the sync target must be a public https URL. A misconfigured
// or compromised WEBSITE_SYNC_URL must not make the CRM POST signed payloads to
// loopback/private/link-local/metadata endpoints. Literal-IP check only — the
// expected value is a public DNS name; DNS-rebinding is out of scope here.
export function isAllowedSyncUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== "https:") return false
  // Strip trailing DNS-root dot(s) before every check. Without this,
  // `localhost.` slips past the localhost test AND `127.0.0.1.` slips past the
  // numeric/dotted-quad checks below (the empty last label breaks both regexes),
  // so the guard would post signed payloads to loopback.
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase()
  if (host === "localhost" || host.endsWith(".localhost")) return false
  if (isNonCanonicalNumericHost(host) || isPrivateOrReservedV4(host)) return false
  // Reject ALL IPv6 literals: the expected value is a public DNS name, and
  // abbreviated/IPv4-mapped forms (::ffff:127.0.0.1, fe9x link-local, ::)
  // evade prefix-based range checks.
  if (host.includes(":")) return false
  return true
}

// True only when both halves of the webhook pair are set — the UI hides the
// resync control otherwise, since sync is an opt-in integration.
export function isWebsiteSyncConfigured(): boolean {
  return !!process.env.WEBSITE_SYNC_URL && !!process.env.WEBSITE_SYNC_SECRET
}

/**
 * Outcome of one website sync. `ok: true` also covers "sync disabled" and
 * "skipped" (never-published draft) — nothing needed to reach the website.
 * `ok: false` means the website may now disagree with the CRM (e.g. an
 * unpublished or deleted event is still live) and the caller should warn the user.
 */
export type WebsiteSyncResult = { ok: true; skipped?: boolean } | { ok: false; error: string }

/** User-facing warning shown when a website push failed after retries. */
export const WEBSITE_SYNC_WARNING =
  "Saved, but the website could not be updated. The public site may be out of date. An admin can use Resync website on the Events page."

/** Thrown for HTTP/config failures; `retryable` is false for errors a retry cannot fix. */
class WebsiteSyncError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable: boolean) {
    super(message)
    this.retryable = retryable
  }
}

/**
 * Retry policy for a single website push. Mutable so tests can inject a no-op
 * `sleep` (default backoff is real: 500ms then 1500ms between attempts).
 */
export const syncRetryConfig: { attempts: number; delaysMs: number[]; sleep: (ms: number) => Promise<void> } = {
  attempts: 3,
  delaysMs: [500, 1500],
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * Run a push with bounded retry and backoff. Non-retryable errors (4xx other
 * than 408/429, blocked URL) fail immediately; transport errors, timeouts,
 * 5xx, 408 and 429 are retried up to `syncRetryConfig.attempts` times.
 * @param fn - the push to attempt.
 * @throws the last error once attempts are exhausted or the error is non-retryable.
 */
async function withRetry(fn: () => Promise<void>): Promise<void> {
  const { attempts, delaysMs, sleep } = syncRetryConfig
  for (let attempt = 1; ; attempt++) {
    try {
      await fn()
      return
    } catch (e) {
      const retryable = !(e instanceof WebsiteSyncError) || e.retryable
      if (!retryable || attempt >= attempts) throw e
      await sleep(delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0)
    }
  }
}

/**
 * Push with retry and convert the outcome to a `WebsiteSyncResult`; never throws.
 * @param payload - the upsert/delete body.
 * @param what - log label.
 */
async function pushWithResult(payload: object, what: string): Promise<WebsiteSyncResult> {
  try {
    await withRetry(() => postToWebsite(payload))
    return { ok: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    logger.error(`[website-sync] ${what} failed`, { error })
    return { ok: false, error }
  }
}

// POST a signed payload. No-op when sync env is unset (feature disabled). Throws on
// transport/HTTP error; `pushWithResult` (retry + result) or the resync loop handles it.
async function postToWebsite(payload: object): Promise<void> {
  const url = process.env.WEBSITE_SYNC_URL
  const secret = process.env.WEBSITE_SYNC_SECRET
  if (!url && !secret) return // sync feature not configured at all — intentional, no-op
  if (!url || !secret) {
    // Exactly one of the pair is set — almost certainly a misconfiguration
    // (e.g. one env var typo'd or missed on deploy), not an intentional
    // disable. Warn instead of silently no-op'ing so it surfaces.
    logger.warn("[website-sync] misconfigured — only one of WEBSITE_SYNC_URL/WEBSITE_SYNC_SECRET is set, sync is disabled", {
      urlSet: !!url,
      secretSet: !!secret,
    })
    return
  }
  if (!isAllowedSyncUrl(url)) {
    throw new WebsiteSyncError("Website sync blocked: WEBSITE_SYNC_URL is not a public https URL", false)
  }

  // Per-request idempotency + replay token, carried inside the signed
  // body so the existing signature covers it (no signature-format change).
  // The receiver dedups by this nonce: kills infra-level retry double-applies and
  // rejects captured-payload replays even within the timestamp window. Backward-
  // compatible — an older receiver ignores the unknown field, and upserts/deletes are
  // already idempotent by crmId so a missed dedup is harmless.
  const body = JSON.stringify({ ...payload, nonce: randomUUID() })
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = signBody(timestamp, body, secret)

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sync-Timestamp": timestamp,
      "X-Sync-Signature": signature,
    },
    body,
    // A stalled website must not hang the CRM action — errors are caught by
    // callers, but a hung socket would otherwise block the await indefinitely.
    signal: AbortSignal.timeout(8000),
    // Never follow redirects: a compromised/misconfigured target could 301 the
    // signed payload to an arbitrary host.
    redirect: "error",
  })
  if (!res.ok) {
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429
    throw new WebsiteSyncError(`Website sync failed: ${res.status}`, retryable)
  }
}

/**
 * Ids (from `ids`) that have an EVENT_PUBLISHED or EVENT_UNPUBLISHED audit row, i.e. the website may
 * already hold them. Used to skip pushing drafts that were never published.
 * @param ids - candidate Event.ids.
 */
async function everPublishedIds(ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set()
  const rows = await prisma.auditLog.findMany({
    where: { action: { in: ["EVENT_PUBLISHED", "EVENT_UNPUBLISHED"] }, resourceType: "Event", resourceId: { in: ids } },
    select: { resourceId: true },
    distinct: ["resourceId"],
  })
  return new Set(rows.flatMap((r) => (r.resourceId === null ? [] : [r.resourceId])))
}

/**
 * Push one event's current state (upsert). Covers create, update, publish and
 * unpublish — the website mirrors isPublished and hides drafts itself. A draft
 * that was never published is skipped (nothing on the website to update).
 * Retries transient failures; never throws.
 * @param eventId - Event.id
 * @returns `{ ok: false }` when the website could not be updated, so the action can warn the user.
 */
export async function syncEventToWebsite(eventId: number): Promise<WebsiteSyncResult> {
  // Sync fully off (neither var set): skip the DB reads. A half-set pair still
  // falls through so postToWebsite logs its misconfiguration warning.
  if (!process.env.WEBSITE_SYNC_URL && !process.env.WEBSITE_SYNC_SECRET) return { ok: true, skipped: true }
  try {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: SYNC_SELECT })
    if (!event) return { ok: true, skipped: true }
    if (!event.isPublished && !(await everPublishedIds([eventId])).has(eventId)) return { ok: true, skipped: true }
    return await pushWithResult({ action: "upsert", event: buildEventPayload(event) }, "upsert")
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    logger.error("[website-sync] upsert failed", { error })
    return { ok: false, error }
  }
}

type WebsiteDeletePayload = { action: "delete"; crmId: number; revision: string }

// Revision string shared by upserts (Event.updatedAt) and deletes (send time):
// ISO 8601 UTC, ms precision, so receivers compare them as plain strings.
function toRevision(d: Date): string {
  return d.toISOString()
}

// Tell the website to remove a deleted event. `revision` is the send time of the
// delete (taken after the delete committed, so it is later than the event's last
// `updatedAt`): the receiver keeps it as a tombstone and drops any upsert whose
// revision is not newer, so an upsert that arrives late cannot resurrect the event.
// Retries transient failures and never throws. On `{ ok: false }` the delete is
// re-sent later by Resync, which replays it from the EVENT_DELETED audit row.
export async function syncEventDeletion(crmId: number): Promise<WebsiteSyncResult> {
  const payload: WebsiteDeletePayload = { action: "delete", crmId, revision: toRevision(new Date()) }
  return pushWithResult(payload, "delete")
}

// Backstop: re-push every event (e.g. after a missed webhook or a website restore)
// and replay audited deletions (a failed delete webhook is otherwise never retried).
// take: 500 is a safety cap — the parish has dozens of events.
const RESYNC_CONCURRENCY = 15
const RESYNC_LIMIT = 500
export async function resyncAllEvents(): Promise<{ synced: number; failed: number; truncated: boolean; disabled: boolean }> {
  // When sync is unconfigured, postToWebsite silently no-ops (resolves) — so a
  // naive count would report every event as "synced" when nothing was sent.
  // Signal disabled so the caller reports honestly instead.
  if (!isWebsiteSyncConfigured()) {
    logger.warn("[website-sync] resync requested but sync is disabled (WEBSITE_SYNC_URL/SECRET unset)")
    return { synced: 0, failed: 0, truncated: false, disabled: true }
  }
  const allEvents = await prisma.event.findMany({ select: SYNC_SELECT, take: RESYNC_LIMIT, orderBy: { id: "asc" } })
  // A full result set means there may be more events beyond the cap that were
  // never resynced — surface it so the admin isn't told "all synced" falsely.
  const truncated = allEvents.length === RESYNC_LIMIT
  // Drafts that were never published are not on the website: skip them (they stay
  // in `liveIds` below so a replayed delete is never sent for a live event).
  const draftIds = allEvents.filter((e) => !e.isPublished).map((e) => e.id)
  const published = await everPublishedIds(draftIds)
  const events = allEvents.filter((e) => e.isPublished || published.has(e.id))
  if (truncated) {
    logger.warn("[website-sync] resync hit the event cap — events beyond it were not synced", { cap: RESYNC_LIMIT })
  }
  let synced = 0
  let failed = 0
  // Process in concurrent batches rather than one-at-a-time: a serial loop is
  // (event count × 8s timeout) worst case (~4000s at the 500 cap), which would
  // hang the admin action. Batching bounds wall time to (batches × 8s) while
  // capping simultaneous in-flight requests to the website.
  for (let i = 0; i < events.length; i += RESYNC_CONCURRENCY) {
    const batch = events.slice(i, i + RESYNC_CONCURRENCY)
    const results = await Promise.allSettled(
      batch.map((event) => postToWebsite({ action: "upsert", event: buildEventPayload(event) }))
    )
    results.forEach((r, j) => {
      if (r.status === "fulfilled") {
        synced++
      } else {
        logger.error("[website-sync] resync failed for event", { eventId: batch[j].id, error: r.reason instanceof Error ? r.reason.message : String(r.reason) })
        failed++
      }
    })
  }
  const deletes = await replayDeletedEvents(new Set(allEvents.map((e) => e.id)))
  synced += deletes.synced
  failed += deletes.failed
  // Truncation of either the live events or the audited-delete replays means some were not resynced.
  return { synced, failed, truncated: truncated || deletes.truncated, disabled: false }
}

/**
 * Re-send delete webhooks for events deleted in the CRM, so a delete whose
 * original webhook failed (timeout / non-2xx, only logged by `syncEventDeletion`)
 * is reconciled by Resync. Sources the IDs from the `EVENT_DELETED` audit rows
 * (no new table) and uses each row's DB-assigned `createdAt` as the revision (stable
 * across replicas; upserts still use the app clock via `updatedAt`, so keep clocks in
 * sync). The replay revision is earlier than the original send-time revision, so
 * receivers must keep the highest tombstone revision. Deletes are idempotent by crmId.
 * @param liveIds - ids of events that still exist; never sent a delete.
 * @returns counts of delete replays that succeeded / failed, and whether the audit
 * query hit the replay cap (older deletions beyond it were not replayed).
 */
async function replayDeletedEvents(liveIds: Set<number>): Promise<{ synced: number; failed: number; truncated: boolean }> {
  const rows = await prisma.auditLog.findMany({
    where: { action: "EVENT_DELETED", resourceType: "Event", resourceId: { not: null } },
    select: { resourceId: true, createdAt: true },
    distinct: ["resourceId"],
    orderBy: { id: "desc" },
    take: RESYNC_LIMIT,
  })
  const truncated = rows.length === RESYNC_LIMIT
  if (truncated) {
    logger.warn("[website-sync] resync hit the delete-replay cap — older deletions were not replayed", { cap: RESYNC_LIMIT })
  }
  const byId = new Map<number, Date>()
  for (const r of rows) {
    if (r.resourceId !== null && !liveIds.has(r.resourceId) && !byId.has(r.resourceId)) {
      byId.set(r.resourceId, r.createdAt)
    }
  }
  const entries = [...byId]
  let synced = 0
  let failed = 0
  for (let i = 0; i < entries.length; i += RESYNC_CONCURRENCY) {
    const batch = entries.slice(i, i + RESYNC_CONCURRENCY)
    const results = await Promise.allSettled(
      batch.map(([crmId, at]) => {
        const payload: WebsiteDeletePayload = { action: "delete", crmId, revision: toRevision(at) }
        return postToWebsite(payload)
      })
    )
    results.forEach((r, j) => {
      if (r.status === "fulfilled") {
        synced++
      } else {
        logger.error("[website-sync] resync delete failed for event", { eventId: batch[j][0], error: r.reason instanceof Error ? r.reason.message : String(r.reason) })
        failed++
      }
    })
  }
  return { synced, failed, truncated }
}
