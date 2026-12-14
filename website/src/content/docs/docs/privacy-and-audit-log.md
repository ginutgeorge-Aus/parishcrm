---
title: "Privacy and Audit Log"
description: "ParishCRM ships a public privacy policy page, an append-only audit log covering the sensitive actions staff take, and scheduled purges of personal information…"
---

ParishCRM ships a public privacy policy page, an append-only audit log covering the
sensitive actions staff take, and scheduled purges of personal information that has passed
its retention window. This page covers each of these. See [Data-Encryption](/parishcrm/docs/data-encryption/) for how the
underlying fields are protected, and [Roles-and-Permissions](/parishcrm/docs/roles-and-permissions/) for who can see what.

## Using it

- The privacy policy is public at `/privacy` — reachable without logging in, since privacy
  legislation typically requires it be visible to anyone, not just members.
- Anyone with accounting access can view relevant audit trail entries where the UI surfaces
  them (e.g. who sent a receipt, and when, on the receipt-audit and transaction pages). The
  recipient address itself is shown only to roles that can see people records; `AUDITOR` sees
  "Hidden".
- An ADMIN can export a full JSON record of a person's stored data via the person export
  feature — used to respond to an access request.
- The app's in-process scheduler runs the four retention purges once a month; there's no
  "purge now" button in the UI. With the scheduler off, or with `PII_PURGE=false` (which skips
  all four purges even while the scheduler runs), run the purge scripts yourself, ideally
  monthly — see **How it works**.

## How it works

**Privacy policy page.** `src/app/(public)/privacy/page.tsx` renders a static policy
covering what's collected, how it's used, who it's disclosed to (third-party processors used
to run the app — CAPTCHA, payment processing, hosting/email delivery), retention periods,
and how to request access or correction. It pulls the parish's own name and contact email
from in-app settings rather than being hardcoded, and it's on the public-path allowlist (see
[Security-Model](/parishcrm/docs/security-model/)) so it loads without authentication.

**Audit log.** Every sensitive action — user creation/edit/unlock/delete, sign-in and failed
sign-in, accounting mutations and financial-report views/exports, bulk data exports,
CSV/bank-statement imports, pastoral-note views, receipt sends, trusted-device grants — is
written to an append-only audit table via a single `logAudit(userId, action, resourceType,
resourceId?, metadata?, ip?)` helper (`src/lib/audit.ts`). The write never throws back into
the calling request — a database outage or schema drift must not take down the primary
action the user was performing — but a failed audit write is itself logged, so a systemic
audit-logging failure doesn't go silently unnoticed. The exception is financial and
safeguarding records (accounting settings, invoices, customers, payment accounts, giving
and DGR receipt drafts, clearances, person/family deletes): their audit row is written by
`logAuditTx` in the same database transaction as the change, so if the audit write fails the
change is rolled back and the user is asked to retry. The recorded IP address is always the
one derived from the trusted reverse proxy's header position, never a raw, client-spoofable
value.

**Clearance records.** WWCC / Safe Ministry changes are audited as `CLEARANCE_ADDED`, `CLEARANCE_UPDATED`, `CLEARANCE_VERIFIED`, `CLEARANCE_UNVERIFIED` and `CLEARANCE_REMOVED` against the person. Every time a clearance document is opened, `CLEARANCE_VIEWED` is recorded with the client IP. The audit entries carry the clearance type and id only — never the WWC number, note or file contents. The document route answers `404` to anyone who may not manage clearances (including read-only VIEWER accounts), and is rate-limited.

**Sacramental register.** Adds, edits and deletes are audited as `SACRAMENT_RECORD_CREATED`, `SACRAMENT_RECORD_UPDATED` and `SACRAMENT_RECORD_DELETED`, each certificate PDF as `SACRAMENT_CERTIFICATE_PRINTED`, and each opening of an entry's detail or edit page as `VIEW_SACRAMENT_RECORD`, against the register entry. The entries carry the register number, rite and person ids only, never the encrypted spouse name, godparents or notes. See [Sacramental Register](/parishcrm/docs/sacramental-register/).

**Event confirmation mail.** When the per-event or global confirmation-mail budget runs out, a system `EVENT_MAIL_BUDGET_EXHAUSTED` entry is recorded (at most one per hour per budget per server process). Metadata is the scope (`event:<id>` or `global`) only.

**What's deliberately *not* logged.** Metadata is scoped to avoid duplicating the very PII
the log exists to hold accountable access to — for example, a person-record update logs
which family the person belongs to, not the person's new phone number or notes content.

**Read access to audit data.** Audit entries aren't generally browsable as a raw log by
non-admins; specific views surface relevant slices to the roles that need them — for
example, accounting roles (including `AUDITOR`) can see that and when a giving receipt was
emailed, as part of receipt-audit accountability, but the recipient address is hidden from
roles without people access, so `AUDITOR` cannot see member PII (see [Roles-and-Permissions](/parishcrm/docs/roles-and-permissions/) for why `AUDITOR` is excluded from people/family records
generally).

**PII retention purges.** Four retention purges (each with an operator script) anonymise personal data once it's no longer
needed for its original purpose, while preserving the aggregate figures accounting still
needs:

- **Event registration data** — six months after an event ends, registrant and attendee
  contact details, names, and free-text custom-question answers (dietary/medical/
  accessibility/emergency-contact information) are scrubbed from registrations, the
  waitlist, and any lingering checkout-session payloads for that event. Financial aggregates
  (amounts, quantities, payment status, timestamps) are left untouched, since those are still
  needed for financial record-keeping. Events with no date (recurring) are aged from each
  row's own creation date instead (registration, waitlist entry and checkout session each on
  their own clock). An undated event's unpaid (pending) registration is skipped until it is
  paid or cancelled, since the event is still running and the registrant may yet
  pay. The checkout-session copy of a registrant's
  details is also blanked about an hour after the checkout is claimed, once its registration
  token is linked. If the token link is delayed (for example crash recovery on a Stripe
  redelivery), the copy is blanked after the link instead.
- **Membership applications** — once an application has been decided (approved or rejected)
  and that decision is older than the retention window, its encrypted payload, signature
  image, and contact details are scrubbed. Applications still awaiting a decision are never
  touched. The decision itself (status, who reviewed it, when, any review note) is preserved
  so the historical record of *that a decision was made* survives even though the underlying
  personal data doesn't.

- **Sunday School registrations** — once a parent's registration request has been approved or
  rejected and that decision is more than 12 months old, its encrypted payload (children's dates of
  birth, health notes, emergency contact), the parent's contact details and name, and any review
  note are scrubbed. Requests still awaiting review are never touched. The status, reviewer,
  review date and linked family are kept.

- **Venue booking text** — the free-text purpose and notes on a venue booking are cleared 24 months after the booking date. The date, times, status and invoice history are kept. Purpose is shown on the public calendar link, so do not enter personal names in it.

All purges are idempotent — registrations and applications track an "already anonymised" marker, and venue text is simply already blank, so
re-running is a no-op for rows already handled. The app's in-process scheduler runs all four
purges once a month (see [Scheduled Jobs](/parishcrm/docs/scheduled-jobs/)), so with the
default setup there is nothing to schedule. If you turned the scheduler off
(`IN_APP_CRON=false`), or want to preview or run a purge by hand, use the scripts. They share
the same code, are dry-run by default and need `--apply --yes` to write. Run them against the
production database from a checkout at the same tag as your deployment:

```bash
npx tsx --env-file=.env scripts/purge-registration-pii.ts --apply --yes
npx tsx --env-file=.env scripts/purge-membership-application-pii.ts --apply --yes
npx tsx --env-file=.env scripts/purge-sunday-school-registration-pii.ts --apply --yes
npx tsx --env-file=.env scripts/purge-venue-usage-text.ts --apply --yes
```

Run each without flags first to review the dry-run output. See
[Operations Scripts](/parishcrm/docs/operations-scripts/).

**Data access/correction requests.** The privacy policy directs data-subject requests to the
parish office. Operationally, an ADMIN can produce a full JSON export of a person's stored
data (contact details, family, financial giving history, sacramental register entries as the person or as a CRM spouse, etc.) for exactly this purpose; the
export action itself is audit-logged.

**Read-only integrity check.** A separate diagnostic script (not a purge) scans every field
that's supposed to be encrypted at rest and checks it actually is, checks the email
blind-index is complete, and verifies a handful of invariants the database schema can't
enforce on its own. It changes nothing — it's meant to be run periodically against
production (or a restored backup) as a health check, exiting non-zero if it finds anything
wrong.

## Configuration

| Variable | Purpose |
|---|---|
| `CHURCH_NAME` / in-app "Church Information" settings | Populates the parish name shown on the privacy policy page. In-app settings take precedence over the environment fallback. |
| `GMAIL_USER` / equivalent contact settings | Sourced for the "contact the office" details shown on the privacy page. |

Retention windows (how long after an event, or after a membership decision, data is purged)
and the audit log's action list are fixed in code, not environment-configurable — see
`src/lib/registrationRetention.ts`, `src/lib/membershipRetention.ts`, and the `logAudit` call
sites throughout `src/lib/actions/` for the authoritative list of what's tracked.
