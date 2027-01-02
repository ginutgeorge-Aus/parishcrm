---
title: "Upgrading"
description: "ParishCRM releases are tagged (vX.Y.Z) and published as both a git tag and a container image (ghcr.io/<owner>/<repo>:vX.Y.Z). Upgrading means moving both the…"
---

ParishCRM releases are tagged (`vX.Y.Z`) and published as both a git tag and
a container image (`ghcr.io/<owner>/<repo>:vX.Y.Z`). Upgrading means moving
both the database schema and the running container to a new tag together.

## Steps

1. **Back up the database.** Always, before any upgrade that includes a
   schema migration.
2. **Restart the container on the new image tag** — pull
   `ghcr.io/<owner>/<repo>:vX.Y.Z` and recreate the container (or however
   your platform rolls out a new image). The container runs
   `prisma migrate deploy` before the server starts, applying any new
   migrations (a no-op if there are none).
3. **If you set `MIGRATE_ON_START=false`**, run migrations yourself from a
   source checkout at the same tag *before* step 2:
   ```bash
   git fetch --tags && git checkout vX.Y.Z && npm ci
   npx prisma migrate deploy
   ```
   Never use `prisma db push` or `migrate dev` against a real deployment —
   only `migrate deploy`.
4. **On Railway**, change the app service's image tag (Settings → Source) and
   redeploy.
5. **Check `<your-url>/api/health`** returns `200` after the restart.

## Production: separate migration role

By default the container migrates on boot with the app's own database role,
which therefore needs DDL rights. For production, set `MIGRATE_ON_START=false`,
give the app a least-privilege role (no DDL), and run `npx prisma migrate deploy`
from a checkout at the same tag using a separate migration role before starting
the new image (the Prisma config reads `DIRECT_URL` before `DATABASE_URL`, so
point `DIRECT_URL` at the migration role if you set it). Grant the app role
`SELECT/INSERT/UPDATE/DELETE` on tables and `USAGE, SELECT` on sequences, with
`ALTER DEFAULT PRIVILEGES FOR ROLE <migration_role>` so tables added by later
migrations are covered; the full SQL is in the self-hosting guide.

Tables the app role already created are still owned by it, and grants do not move
ownership, so the migration role cannot `ALTER` them. Either use the current owner as
the migration role, or run `ALTER TABLE <table> OWNER TO <migration_role>;` once for each
table (and sequences, enums and `_prisma_migrations`) before switching roles.

A failed migration makes a `MIGRATE_ON_START=true` container restart in a loop. Stop it,
then either:

- **Restore the backup.** It predates the failed migration, so there is no failed record:
  fix the original cause and re-run `npx prisma migrate deploy`. Do not run `migrate resolve`.
- **Fix in place.** The failed record remains. Undo any objects the migration partly
  created, then run `npx prisma migrate resolve --rolled-back <name>`. Use `--applied <name>`
  only after you have run the rest of the migration's SQL by hand and verified the schema.
  Then re-run `migrate deploy`.

## What to keep unchanged

- **`ENCRYPTION_KEY*`** and **`AUTH_SECRET`** must stay exactly the same
  across upgrades. Rotating `ENCRYPTION_KEY*` is a deliberate, separate
  procedure (see [Environment Variables](/parishcrm/docs/environment-variables/) →
  Encryption key rotation) — not something that happens incidentally during
  a version upgrade.
- Any custom `THEME_*` / `CHURCH_*` / `APP_*` values you've set — a version
  upgrade never resets configuration.

## Release notes

Check the project's `CHANGELOG.md` for what changed in each release —
notable user-facing changes are also surfaced in-app under **Help → What's
New** after you sign in (see [Help and What's New](/parishcrm/docs/help-and-whats-new/)).

### Data minimisation in import keys

Bank import references and petty-cash CSV import keys now store a keyed hash in place of payer, payee and donor text.
New records use the new form straight away, and an older version cannot match them: do not import bank statements or
petty-cash files until every older replica has stopped, and if you roll back after importing on the new version, do not
re-import overlapping files. To convert existing records, **deploy the new version first**, then run
`hash-bankref-account` and `hash-pettycash-importkey` with `--host <host:port>` (dry run, then `--apply --yes`).
Full steps are in the repository's `docs/operations.md`.

## If something goes wrong

- If `prisma migrate deploy` fails partway, don't try to hand-edit migration
  state — restore the pre-upgrade database backup and get back to a known
  state before retrying.
- If you need to buy time on a risky upgrade step (e.g. a long migration),
  put the site into [maintenance mode](/parishcrm/docs/operations-scripts/#maintenance-mode)
  first so users see a clear "we'll be back shortly" page instead of errors.

## Related pages

- [Installation](/parishcrm/docs/installation/)
- [Environment Variables](/parishcrm/docs/environment-variables/)
- [Operations Scripts](/parishcrm/docs/operations-scripts/)
- [Data Encryption](/parishcrm/docs/data-encryption/)
