---
title: "Event Website Webhook"
description: "Optional one-way sync that pushes every event change from ParishCRM to your parish's public website, so the site can list upcoming events without its own…"
---

Optional one-way sync that pushes every event change from ParishCRM to your parish's public website, so the site can list upcoming events without its own admin screen. Off by default.

## Using it

1. Set `WEBSITE_SYNC_URL` and `WEBSITE_SYNC_SECRET` (see [Environment Variables](/parishcrm/docs/environment-variables/)) and restart.
2. Build a receiver on your website that follows the contract below.
3. From then on, creating, editing, publishing, unpublishing or deleting an event (see [Events Overview](/parishcrm/docs/events-overview/)) sends a signed webhook automatically.
4. If the website missed changes, an ADMIN can click **Resync website** on `/events` to re-send every event and replay deletions.

## How it works

The CRM can push event changes (drafts included, flagged by `isPublished`) to
an external website so it can list upcoming events without its own admin.
**Off by default** — enabled only when both env vars are set (see [Environment Variables](/parishcrm/docs/environment-variables/)):

| Var | Meaning |
|-----|---------|
| `WEBSITE_SYNC_URL` | Receiver endpoint. Must be a public `https://` URL — loopback, private, link-local, CGNAT/benchmark IPv4, non-canonical IPv4 encodings and all IPv6 literals are refused (canonical public IPv4 is allowed). Literal-host check only — a DNS name that resolves to a private address is **not** blocked. |
| `WEBSITE_SYNC_SECRET` | Shared HMAC key (e.g. `openssl rand -base64 32`). |

URL without secret fails startup env validation (the server won't boot).
Secret without URL boots, sends nothing, and logs a misconfiguration warning on
each sync attempt.
When configured, ADMINs also get a **Resync website** button on `/events` that
re-sends an `upsert` for every existing event (lowest id first, capped at 500;
the button reports when the cap was hit). It also replays a `delete` for each
event deleted in the CRM (read from the `EVENT_DELETED` audit log, most recent
500, `revision` = the audit row's timestamp), so a delete whose webhook failed
is recovered. A delete the audit log never recorded (e.g. a database restored
from an older backup) is not replayed and must be removed on the website by hand.

Sender: `src/lib/websiteSync.ts`. Delivery is synchronous best-effort: the
event action awaits the POST, so a slow or unreachable receiver can delay a
save by up to the 8 s timeout per attempt. Transient failures (network, timeout,
5xx, 408, 429) are retried up to 3 attempts with 0.5 s / 1.5 s backoff; other
4xx errors are not retried. A failure never fails the action, but the user sees
a warning that the website may be out of date (publish toggle, edit page after
save, events list after delete) and it is logged. Events that were never
published (no `EVENT_PUBLISHED`/`EVENT_UNPUBLISHED` audit row) are not pushed,
and Resync skips them. Resync itself does not retry (click it again). A failed
delete is re-sent by Resync.

### Request

`POST <WEBSITE_SYNC_URL>`, 8 s timeout, redirects are **not** followed.

| Header | Value |
|--------|-------|
| `Content-Type` | `application/json` |
| `X-Sync-Timestamp` | Unix seconds, as a string |
| `X-Sync-Signature` | hex `HMAC-SHA256(secret, "<timestamp>.<raw body>")` |

Body is one of:

```jsonc
// Create / update / publish / unpublish
{ "action": "upsert", "event": { /* payload below */ }, "nonce": "<uuid>" }

// Event deleted in the CRM
{ "action": "delete", "crmId": 42, "revision": "2026-01-01T00:00:00.000Z", "nonce": "<uuid>" }
```

`event` payload (`WebsiteEventPayload`):

| Field | Type | Notes |
|-------|------|-------|
| `crmId` | number | Stable key — upsert/delete by this |
| `title` | string | |
| `description` | string \| null | |
| `category` | string | |
| `kind` | string | `one_off` or `recurring` |
| `date`, `endDate` | ISO 8601 \| null | `date` set for one-off events only |
| `recurs`, `recursLabel` | string \| null | Recurring events only |
| `startTime` | string \| null | |
| `location` | string \| null | |
| `isPublished` | boolean | Receiver must hide `false` events itself (drafts are sent too) |
| `registerUrl` | string \| null | CRM public page `/e/<slug>`; only when the event has ticket types and `AUTH_URL`/`NEXTAUTH_URL` is set |
| `imageUrl` | string \| null | Pasted image URL, else the CRM's uploaded-banner URL (needs `AUTH_URL`/`NEXTAUTH_URL`) |
| `revision` | ISO 8601 string | Event's last-updated time, millisecond precision — see ordering below |

### Receiver MUST

1. Recompute the signature over `<X-Sync-Timestamp>.<raw body bytes>` and compare in constant time.
2. Reject when `abs(now - X-Sync-Timestamp) > 300` seconds (replay window).
3. Drop any `nonce` already processed. Retain seen nonces for at least 600 s
   (twice the skew window — a request stamped 300 s ahead stays timestamp-valid
   for ~600 s after first receipt).
4. Return 2xx on success — any other status is logged as a failed sync.

Nonce dedup is essential, not optional: replaying an older upsert after a
newer update or delete would overwrite the newer state or resurrect a deleted
event.

Delivery order is **not** guaranteed: two near-simultaneous saves (or a save
racing a resync) can arrive out of order. To drop a stale snapshot, store each
event's `revision` and skip an upsert whose `revision` is **strictly older**
than the stored one (ISO 8601 UTC strings of equal format compare correctly as
plain strings). Apply when equal — every synced change (including banner and
ticket-type edits, written in the same transaction as the event row) advances
`revision`, so an equal revision is the same snapshot, and re-applying it lets
**Resync website** repair a receiver whose copy drifted. Two saves landing in
the same millisecond could share a revision; that is an accepted residual risk
(staff edits, and the event editor already rejects a save made over a newer
version). Treat a missing stored
revision as "apply". A payload without a `revision` (from an older CRM) is also
"apply", unless a tombstone exists for that `crmId`: reject it then.

Deletes carry a `revision` too (the CRM's send time after the delete committed).
On delete, remove the event and keep a tombstone (`crmId` + delete `revision`);
skip any later upsert whose `revision` is not strictly newer. Do the tombstone
check and the event write atomically (a transaction or lock per `crmId`).
Keep the highest delete `revision` per `crmId`: **Resync website** replays deletes
with an earlier revision than the original, which must not lower the tombstone.
Purge tombstones when the CRM database is restored or reset, since `crmId`s
restart, and expire them after about 30 days. A delete whose webhook failed is
logged; running **Resync website** replays it (deletes are idempotent by `crmId`).
