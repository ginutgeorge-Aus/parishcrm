# Operations

> Generic, public operations reference. Monitoring/contact specifics are placeholders.
> (Private deployments: keep live production values in the gitignored `docs/private/operations.md`.)

## One-off ops scripts

Run via `npx tsx scripts/<name>.ts`. Backfills are **idempotent + dry-run by default** — pass the write flag only after a dry run looks right.

**`--host` is mandatory** on every `encrypt-*` script, `rehash-mobile`, `backfill-email-hash`, `backfill-mobile-hash`, `backfill-suburb-hash`, `backfill-intake-notes`, `hash-pettycash-importkey` and `hash-bankref-account`, dry runs included. Pass the `host:port` of the `DATABASE_URL` you mean to hit (e.g. `--host db.example.com:5432`; the port is part of the value, as the script prints it on its `Target DB host:` line). A port left out of `DATABASE_URL` counts as `PGPORT` if that is set, else `5432` (the pg driver's rule), so state the port in `DATABASE_URL` and in `--host`. A `DATABASE_URL` with no host (`postgresql:///db`) is refused. If `DATABASE_URL` repeats `?host=` or `?port=`, the last value counts, as the pg driver uses it. A missing or unparseable `DATABASE_URL`, a missing flag, or a value that does not match makes the script exit non-zero before it reads or writes anything.

| Script | Purpose |
|--------|---------|
| `create-admin-user` | Create an ADMIN account |
| `encrypt-person-email`, `encrypt-family-location`, `encrypt-registration-contact`, `encrypt-petty-cash-fields` (also encrypts closed-session close notes, `PettyCashSession.notes`), `encrypt-petty-cash-transfer`, `encrypt-transaction-notes`, `encrypt-person-notes`, `encrypt-audit-phase1-fields` | Encryption backfills (idempotent, dry-run default). `encrypt-transaction-notes` encrypts historical plaintext `Transaction.notes` at rest; `encrypt-person-notes` does the same for `Person.notes`; `encrypt-audit-phase1-fields` encrypts `Person.maritalStatus`/`profession`, `GroupMessage.body`, both `reviewNote` columns and `Transaction.reference`, and hashes the venue calendar + volunteer tokens (run once after deploy: `npx tsx scripts/encrypt-audit-phase1-fields.ts --host <host:port> --apply --yes`) |
| `rotate-encryption-key` | Re-encrypt all fields under a new key (usage in the script header). Safe with the app running: each write is conditional on the ciphertext it read, so a concurrent edit is never reverted. A changed row is re-read and retried (3x); rows that keep changing are reported as conflicts and the run exits non-zero — re-run to finish |
| `backfill-petty-cash-sundays` | Backfill the weekly petty-cash session for past Sundays that never had one auto-opened |
| `backfill-petty-cash-xfer-legs` | Backfill (#487): set `paymentAccountId` to the cash account on legacy `XFER_OUT_` petty-cash legs where it is null. Always prints the count; writes only with `--apply --yes` and exactly one active CASH account. Idempotent, dry-run default |
| `hash-bankref-account` | Backfill (#459): rewrite legacy `Transaction.bankRef` values (and `PettyCashTransfer.linkedDepositBankRef`) that embed the bank account number or payee description to the hashed at-rest format. Idempotent, dry-run default, conflict-safe; see [Bank import: `bankRef` at rest](#bank-import-bankref-at-rest) |
| `hash-pettycash-importkey` | Backfill: replace the payee/donor text inside petty-cash `importKey` with a keyed digest. Idempotent, dry-run default; see [Upgrading: digests in import keys](#upgrading-digests-in-import-keys) |
| `check-pettycash-importkey-dups` | **Read-only** pre-migration safety check — reports duplicate `PettyCashReceipt`/`Expense` `importKey` values before a `@unique` is added |
| `seed-bank-import-rules` | Seed the bank-import memory (`BankImportRule`) from past bank-imported transactions so the review pre-fills category and member. Counting only: a payee becomes a rule when one category holds >= 80% of >= 2 of its rows. Dry run prints rule count, skipped payees (`--show-skipped`) and 12-month coverage; `--apply --yes` writes and never overwrites an existing rule. The dry run prints payee text from the decrypted ledger, so keep the output out of public issues. Run once after the release with the `BankImportRule` migration; the app then keeps learning from every confirmed import |
| `backfill-email-hash` | Populate `Person.emailHash` / `Registration.emailHash` blind index for pre-existing rows |
| `backfill-mobile-hash` | Populate `Person.mobileHash` / `MembershipApplication.mobileHash` blind index; also encrypts pre-existing plaintext `MembershipApplication.mobile` rows |
| `backfill-suburb-hash` | Populate the `Family.suburbHash` blind index (OSS-39) for families written before it existed; see [Upgrading: suburb search index](#upgrading-suburb-search-index) |
| `backfill-intake-notes` | Backfill (#1254): move the legacy `--- Membership form (intake) ---` block from `Family.notes` (visible to VIEWER roles) into the staff-only `Family.intakeNotes`, appending to any existing value. Idempotent, dry-run default (`npx tsx scripts/backfill-intake-notes.ts --host <host:port> [--apply --yes]`). Writes are guarded on the stored `notes`/`intakeNotes`, so a concurrent edit is skipped (re-run); unreadable notes are skipped and counted, never overwritten. Rows whose notes still hold an intake header the splitter did not match are counted and warned about. A block runs from the header to the next blank line (multiline values included). Run it after the release is deployed; rolling the release back afterwards lets old code write intake blocks into `Family.notes` again, so re-run it after any rollback. **Take a DB backup before `--apply`** (the old `notes` value is overwritten) |
| `rehash-mobile` | Recompute the mobile blind index for every row. Each write is conditional on the mobile it read, so a concurrent edit is never given a stale hash (the row is skipped and reported; re-run to finish). Run it on every deployed DB after a release that changes `hmacMobile` (latest: `+61 0412...` / `0061...` forms, AUD-1-12); the operator needs PO approval before running it on prod |
| `audit-data-integrity` | **Read-only** diagnostic — scans encrypted-at-rest fields for plaintext leaks (incl. bank account numbers left in `Transaction.bankRef`), checks `emailHash` completeness, verifies invariants FKs can't enforce. Exits non-zero on any finding; run against prod / a restored dump |
| `purge-registration-pii` | Retention purge — anonymises event-registration PII 6 months after the event ends, preserving financial aggregates. Also covers `Waitlist` and `CheckoutSession.payload`. Idempotent via each table's `anonymizedAt`. The in-app scheduler runs the same code monthly (`src/lib/piiPurge.ts`, AUD-6-17); the script is the manual / dry-run route |
| `purge-venue-usage-text` | Retention purge — blanks `VenueUsage.purpose`/`notes` on bookings dated >24 months ago (AUD-4-35); dates/times/status kept. Idempotent. Runs monthly in the in-app scheduler (shared `src/lib/piiPurge.ts`); the script is the manual / dry-run route |
| `purge-membership-application-pii` | Retention purge — anonymises DECIDED `MembershipApplication` payload/signature/email/mobile/applicantName reviewed >24 months ago; PENDING untouched. Idempotent via `anonymizedAt`. Runs monthly in the in-app scheduler (shared `src/lib/piiPurge.ts`); the script is the manual / dry-run route |
| `purge-sunday-school-registration-pii` | Retention purge — anonymises DECIDED `SundaySchoolRegistration` payload/email/mobile/parentName/reviewNote reviewed >12 months ago; PENDING untouched. Idempotent via `anonymizedAt`. Runs monthly in the in-app scheduler (shared `src/lib/piiPurge.ts`); the script is the manual / dry-run route |
| `unlock-admins` | **Emergency** — clears password + OTP lockout on all ADMIN accounts. Only needed if a brute-force/DAST locks out *every* admin at once (a single lock auto-expires in 15 min; a non-locked admin can also unlock via the Users UI). Dry run by default; run `DATABASE_URL=<prod> npx tsx scripts/unlock-admins.ts --apply --yes` to write |
| `prep-release` | Run by hand on the release-please PR branch (no workflow calls it) — mechanical release prep (`CHANGELOG.md` rename, `whatsNew.ts` entry, test bump). Not a data script. It does not write `/verify` checkpoints — add those by hand to `src/lib/testCheckpoints.ts` on the release PR (a test gates it) |
| `codebase-review` / `file-findings` | CI tooling — optional weekly full-codebase AI review that files findings as `weekly-review`-labelled issues. Not data scripts |

## Petty cash: closing a chained auto-opened session

A weekly session that was auto-opened from an earlier session (its opening balance is carried from it) cannot be closed while that earlier session is still OPEN. The close is refused with "Close the earlier session (<title>) first — this session's opening balance is carried from it.". There is no ADMIN override: closing out of order would freeze a provisional opening balance.

Recovery:

1. Open the session named in the error message (`/accounting/petty-cash`).
2. Close it (ADMIN/PASTOR), entering the counted cash and a variance note if needed. Its final figure is carried into the next session's opening balance; if the opening balance changes, it is updated and audited.
3. If that session was itself auto-opened from an earlier open one, repeat from the oldest open session forward. Close sessions oldest first.
4. Close the session you originally wanted.

Sessions opened by hand (typed-in opening balance) are not chained and can be closed in any order.

## Bank import: `bankRef` at rest

Imported `Transaction.bankRef` values (`ANZ_`/`ANZTR_`/`OFX_`) used to embed the full bank account
number in plaintext: `<PREFIX>_<acct>_<YYYYMMDD>_<amount>_<desc20>_<suffix>` (an OFX FITID suffix or
the description segment can hold it too). Since #459 every occurrence is stored as
`h<first 16 hex of hmacBankRefAccount(acct)>` instead (`h<hex>p<n>` for a prefix cut off at the end
of the 20-char description). The hash is keyed (v1-derived blind index under its own label, separate from the review
draft fingerprint) and deterministic, so exact-ref and cross-format content-key dedup still
work. The browser never sees either form: parse responses mask every occurrence to `*<last4>`, and
confirm restores the real ref from a sealed token, then hashes it before any dedup or insert.

The description segment (payer/payee text) is stored the same way, as `d<16 hex>`.

**Never retire `ENCRYPTION_KEY_V1`.** The bankRef hash is a blind index tied to v1, like `emailHash`/`mobileHash`.
Unlike those, it cannot be rebuilt from a new key once the backfill has run (the account number is gone), so
`rotate-encryption-key` reporting 0 rows on v1 does not make v1 retirable: without it bank import fails closed
(`BANKREF_HASH_ERROR`) and dedup against stored hashed refs is lost permanently.

The same v1 rule covers Sunday School QR badges: the badge signing key is HKDF-derived from `ENCRYPTION_KEY_V1`
only (`deriveDomainKey("ss-badge")`). Rotating to a newer key keeps every printed badge valid; retiring or changing v1
makes all printed badges fail with "Invalid badge" until they are reprinted.

Migration status:

1. **Dual-format matching (shipped with #459)** — parse (`findDuplicateBankRefs`) and confirm
   (`confirmBankImport` exact-ref, `XFER_OUT_` pair and content-key checks) look up both the legacy
   full-number ref/content key and the hashed one. New imports write the hashed form.
2. **Backfill** — `scripts/hash-bankref-account.ts` rewrites legacy refs, including `#n` split
   siblings and `XFER_OUT_` paired legs (the account number comes from the ref's first segment).
   Idempotent and dry-run by default; each write is conditional on the value it read (same pattern
   as `rotate-encryption-key`), so a concurrent change is re-read and retried, never overwritten. A
   row whose hashed form already exists on another row is skipped and reported (review by hand).
   Refs are never printed (only row ids; logged errors are scrubbed of refs). Needs the app's
   `ENCRYPTION_KEY`/`ENCRYPTION_KEY_V1`: `--apply` refuses to write unless the run's v1-derived
   blind-index key matches the database's — a stored `Person.emailHash`/`mobileHash` must recompute
   from its decrypted value (works after `rotate-encryption-key`; falls back to a v1-encrypted
   `Transaction.description` that must decrypt when no such row exists, and refuses when neither
   exists) — because hashing with the wrong key is irreversible. The dry run models the same write units as `--apply` (a deposit plus its `XFER_OUT_` mate, and rows that would hash to the same value) and reports the same collisions, exiting non-zero. A deposit and its
   `XFER_OUT_` paired leg are always rewritten in one transaction (even across batches, and on
   retry after a concurrent change), so the pair is never left half-hashed. Run in a quiet window:

   ```bash
   npx tsx scripts/hash-bankref-account.ts --host <host:port> # dry run: counts legacy rows
   npx tsx scripts/hash-bankref-account.ts --host <host:port> --apply --yes # write
   npx tsx scripts/hash-bankref-account.ts --host <host:port> # confirm 0 rows remain
   npx tsx scripts/audit-data-integrity.ts               # Transaction.bankRef check must pass
   ```

   Exits non-zero if any row was skipped. A release with this change needs a human-reviewed prod
   bump so the backfill is run right after deploy. After it has run, **`ENCRYPTION_KEY_V1` can never
   be retired**: unlike `emailHash`, the hashed refs cannot be rebuilt from a new root (the account
   number is gone).
3. **Drop the legacy branch** of the dual matcher in a later release, once the dry run reports
   zero legacy rows in every deployment and `audit-data-integrity` passes its `Transaction.bankRef`
   check (same detection as the dry run).

`src/__tests__/api/bank-statement-mask.test.ts` pins the hashed write format and dual-format dedup;
`src/__tests__/scripts/hash-bankref-account.test.ts` covers the backfill's idempotency, conflict
safety and key check; `src/__tests__/scripts/legacy-bankref.test.ts` covers the shared legacy-ref
detection the audit uses.

## Upgrading: digests in import keys

Bank import `bankRef` values and petty-cash CSV `importKey` values no longer hold payer, payee or donor text; new
writes store a keyed digest (v1-derived blind index, so `ENCRYPTION_KEY_V1` must be kept). No schema migration.

Order matters:

1. **Deploy this version first**, and let every replica of the older one stop. It matches both the old and new
   forms, so duplicate detection keeps working before, during and after the backfill.
2. Back up the database.
3. Run each backfill: dry run, then `--apply --yes`, then a dry run again (expect 0).

   ```bash
   npx tsx scripts/hash-bankref-account.ts --host <host:port>
   npx tsx scripts/hash-bankref-account.ts --host <host:port> --apply --yes
   npx tsx scripts/hash-pettycash-importkey.ts --host <host:port>
   npx tsx scripts/hash-pettycash-importkey.ts --host <host:port> --apply --yes
   npx tsx scripts/audit-data-integrity.ts
   ```

An older version cannot match digests and would import repeated lines again. That applies to anything the new version
writes, not only to backfilled rows: do not import bank statements or petty-cash files while replicas of both versions
are serving, and after a rollback do not re-import files that overlap ones already imported on the new version. Do not
run the backfills while an older version is serving. The backfills are one-way.

## Upgrading: raw-token fallbacks removed (breaking)

The crew and venue-calendar link lookups no longer fall back to raw (unhashed) tokens, and `CheckoutSession` gains an `expiredAt` column. Links issued before the hash backfill stop working (404) if the backfill has not run. **Before upgrading**, run it from a checkout that includes the `--host` guard (this release or later), against the old deployment's `DATABASE_URL`:

```bash
npx tsx scripts/encrypt-audit-phase1-fields.ts --host <host:port> --apply --yes
```

Re-run it without `--apply` afterwards: it should report nothing left to change. Then upgrade. If you upgraded first, run the script now; the old links start working again, nothing is lost.

## Upgrading: case-insensitive unique User email

Migration `20261028000000_user_email_lower_unique` adds a unique index on `lower("User".email)`. It aborts with a clear error if case-variant duplicates exist (e.g. `Admin@x.com` and `admin@x.com`). Before upgrading, run:

```sql
SELECT lower(email), count(*) FROM "User" GROUP BY 1 HAVING count(*) > 1;
```

Any rows returned must be resolved first (rename or delete the extra accounts). Archiving is not enough: the index covers archived users too, so an archived row keeps its email unless it is tombstoned (`archived+<id>+<email>`) or renamed. No rows means it is safe to upgrade.

## Upgrading: suburb search index

Migration `20261113100000_family_suburb_hash` adds `Family.suburbHash`, a keyed HMAC (v1-derived blind index,
label `suburb`) of the suburb after case and whitespace folding. The families list filters by suburb through it
instead of decrypting every family. The filter is now an **exact** suburb match (`north sydney` matches
`North  Sydney`, but `Sydney` no longer matches `North Sydney`).

New and edited families get the hash on write. After `prisma migrate deploy`, fill it for existing families:

```bash
npx tsx scripts/backfill-suburb-hash.ts --host <host:port>               # dry run: counts rows to hash
npx tsx scripts/backfill-suburb-hash.ts --host <host:port> --apply --yes # write
```

Until the backfill has run, the page still finds unhashed families by decrypting up to 2000 of them per search
(the old behaviour), and says so if that cap is hit. The hash is derived data, so the backfill is safe to re-run.

Rollback: revert the release, then drop the column (`DROP INDEX "Family_suburbHash_idx"; ALTER TABLE "Family"
DROP COLUMN "suburbHash";`) and delete the `20261113100000_family_suburb_hash` row from `_prisma_migrations`.
Leaving the column in place is also harmless: older code ignores it.

## Health Stack

- typecheck: `npx tsc --noEmit`
- lint: `npx eslint .`
- test: `npm test -- --no-coverage`
- deadcode: `npx knip`
- SBOM: `npm run sbom` (CycloneDX format)
- licenses: gated in CI by `dependency-review.yml` (allow-list), which checks only dependencies added or changed by a PR to `main`, not the whole lockfile. An already-installed disallowed dependency is not caught by this gate; no local script

## Stripe webhook secret

Card payments are only marked paid when Stripe's webhook (`<APP_URL>/api/stripe/webhook`) verifies. A stale
or wrong `STRIPE_WEBHOOK_SECRET` makes every delivery 400: the payment completes at Stripe, but the
registration stays unpaid and no confirmation email goes out.

- After a Stripe SDK major bump (the pinned `STRIPE_API_VERSION` moves to a new release train) or any
  endpoint change, recreate the webhook endpoint in the Stripe Dashboard and update `STRIPE_WEBHOOK_SECRET`
  with the new signing secret.
- Boot warning: if `STRIPE_SECRET_KEY` is set but `STRIPE_WEBHOOK_SECRET` is unset or blank, startup logs a
  warning.
- Admin alert: the first signature-verification failure on a request that carried a `stripe-signature`
  header emails every active ADMIN, then stays quiet for 1 hour (the last-sent time is kept in the
  `stripeWebhookAlertLastSentAt` app setting, so a restart does not reset it). Each failure also logs one
  `[stripe-webhook] signature verification failed` warning line (no body, header value or secret).
  Deliveries with no signature header are routine junk traffic and are not alerted.
- Self-hosters: also alert on the log line `STRIPE_WEBHOOK_SECRET unset/corrupt` in your log platform.

## Availability Monitoring

External uptime probe against `/api/health` — the one place that reports a real DB-backed readiness
signal (`SELECT 1` → 200, DB failure → 503, no info leak). An outage must page you before a user notices
. Use an **external** vantage point (independent of your CI runner and hosting region) so the probe
still fires when the region/network/runner is down — a runner-hosted cron shares the same failure domain
and goes blind in exactly the outage it exists to catch.

### Configure (one-time, in your uptime monitor)

| Setting | Value |
|---------|-------|
| Monitor type | HTTP(s) |
| URL | `<APP_URL>/api/health` |
| Interval | 5 min |
| Keyword monitoring | Keyword **exists**, keyword `"status":"ok"` — catches a 200 with a broken body. Add a second keyword monitor where the in-app scheduler is on: keyword `"scheduler":"stale"` must **not** exist (`off` and `unknown` are normal states) |
| Timeout | 30 s |
| Alert contacts | your on-call email / push |
| Alert threshold | Alert after **2** consecutive failures (≈10 min) — absorbs a single transient blip |

## Security Cadence

Lightweight recurring security routine. Match effort to risk + low change rate — no daily scans.

| Check | Cadence | Trigger | Tool |
|-------|---------|---------|------|
| Diff security review | Per PR | Every branch before merge | `/security-review` |
| Dependency CVE audit | Weekly + per PR | CI on dep changes | `npm audit` |
| Dependabot | Continuous | Automated, set once | GitHub |
| Health (tsc+lint+test) | Weekly | Before release | `/health` |
| Web DAST | Monthly | After big feature (auth/events/public pages) | OWASP ZAP on the prod URL |
| Semgrep pack refresh | Monthly | Vendored packs in `.semgrep/registry/` have no auto-update; refresh via PR | `curl -sf https://semgrep.dev/c/p/typescript -o .semgrep/registry/typescript.yml` (same for `react`), review the diff |
| Secret/key audit | Quarterly | + suspected leak | manual review of `ENCRYPTION_KEY`, `AUTH_SECRET`, mail creds |

Tracked in GitHub under label `security-cadence`. Reminders fire via scheduled cron.

## Legacy bank-import audit rows

Audit rows with action `IMPORT_BANK_STATEMENT_REJECTED` written before this change may contain bank payee text (a donor name or reference) in their `reason` metadata. Newer rows hold only a static reason code and a row position. The audit log is append-only (trigger `audit_log_no_mutate`), so the app cannot edit these rows. Whether to purge them is an operator decision.

## Volume seed + decrypt benchmark (OSS-38)

Measures the capped decrypt-in-memory paths (legacy suburb scan, transaction search, people export, people list) at 10k people / 100k transactions. Local DB only; all data synthetic. Needs a throwaway `ENCRYPTION_KEY` (`openssl rand -base64 32`) so PII columns are really encrypted.

```bash
export DATABASE_URL=<local db url> ENCRYPTION_KEY="$(openssl rand -base64 32)"   # same key for BOTH commands; scripts do not read .env.local
ALLOW_DEMO_SEED=true npm run db:seed                  # base admin user, chart of accounts, General fund, payment accounts (throwaway local DB only)
SEED_SCALE=large npx tsx scripts/perf/seed-volume.ts   # ~11 min on prisma dev (PGlite); omit SEED_SCALE for the 2k-person default
npx tsx scripts/perf/bench-decrypt.ts                  # BENCH_RUNS=5 default, prints median ms per path
```

Reference run (prisma dev/PGlite, so DB time is pessimistic; decrypt time is the useful part):

| Path | Rows | Fetch ms | Decrypt ms |
|---|---|---|---|
| Families suburb, legacy scan (cap 2000) | 625 | 61 | 105 |
| Families suburb, hash lookup | 313 | 31 | 50 |
| Transactions search (cap 5000) | 5000 | 316 | 685 |
| People export (cap 10000) | 10000 | 2992 | 4155 |
| People list page (cap 500) | 500 | 160 | 139 |

The transactions-search fetch is understated (the bench selects only id + description; the real query joins six relations). Decrypt costs very roughly 0.1 ms per value (includes per-call keyring parsing), so the export path (3 columns x 10k rows) is the one that grows fastest with the congregation.
