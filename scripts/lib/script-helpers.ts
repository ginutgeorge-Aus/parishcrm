// Shared boilerplate for the one-off ops/backfill scripts in scripts/.
// These scripts all parse the same --apply / --yes flags, default to a dry run,
// print the target DB host, and refuse to write unless BOTH flags are passed.
// Extracting it here keeps the guard semantics identical across every script.

/** Default page size for batched backfills. */
export const DEFAULT_BATCH_SIZE = 100

export interface ScriptArgs {
  /** True when `--apply` was passed — otherwise the script runs as a dry run. */
  apply: boolean
  /** True when `--yes` was passed — confirms the target host before writing. */
  confirmed: boolean
  /** Page size for batched backfills (always DEFAULT_BATCH_SIZE today). */
  batchSize: number
}

/**
 * Parse the standard ops-script flags from `process.argv`, matching the exact
 * behaviour the scripts previously inlined: `--apply` enables writes, `--yes`
 * confirms the target. `batchSize` is fixed at DEFAULT_BATCH_SIZE.
 */
export function parseScriptArgs(): ScriptArgs {
  return {
    apply: process.argv.includes("--apply"),
    confirmed: process.argv.includes("--yes"),
    batchSize: DEFAULT_BATCH_SIZE,
  }
}

/**
 * Host (and port) of a DB connection string, or a safe placeholder if unparseable.
 * Mirrors the pg driver: a `?host=` / `?port=` query parameter overrides the
 * authority, so the --host pin and the logged target match where it connects.
 */
export function dbHost(url: string | undefined): string {
  try {
    const u = new URL(url!)
    // Mirrors pg-connection-string: the LAST repeated ?host=/?port= wins, and an empty winner
    // is falsy so it falls back to the authority (not to an earlier repeat). The authority
    // hostname loses its IPv6 brackets and is percent-decoded, as the driver does.
    const authority = decodeURIComponent(u.hostname.replace(/^\[(.+)\]$/, "$1"))
    // A ?host= value may already carry IPv6 brackets; strip them so re-bracketing is idempotent.
    const rawHost = (u.searchParams.getAll("host").at(-1) || authority).replace(/^\[(.+)\]$/, "$1")
    // Re-bracket IPv6 so a trailing hextet is not mistaken for a port when comparing pins.
    const host = rawHost.includes(":") ? `[${rawHost}]` : rawHost
    const port = u.searchParams.getAll("port").at(-1) || u.port
    return port ? `${host}:${port}` : host
  } catch {
    return "(unparseable DATABASE_URL)"
  }
}

/**
 * Host, port and database name of a connection string (no credentials), or a
 * safe placeholder if unparseable. Lets an operator spot a wrong database.
 */
export function dbTarget(url: string | undefined): string {
  try {
    return `${dbHost(url)}${new URL(url!).pathname}`
  } catch {
    return "(unparseable DATABASE_URL)"
  }
}

/**
 * Enforce the dry-run-by-default guard: if `--apply` was passed without `--yes`,
 * print the refusal message, disconnect Prisma, and exit(1). No-op otherwise.
 *
 * Also honours an optional `--host <expected>` flag (AUD-7-12); the encryption scripts
 * make it mandatory via {@link requireHost}.
 *
 * The default message matches the wording the encrypt/set-default backfill
 * scripts used; `backfill-petty-cash-sundays` passes its own (slightly shorter)
 * text to preserve its exact user-visible output.
 */
export async function requireConfirmation(
  apply: boolean,
  confirmed: boolean,
  disconnect: () => Promise<unknown>,
  message = "Refusing to --apply without --yes. Verify the target host above is correct, then re-run with --apply --yes.",
): Promise<void> {
  if (apply && !confirmed) {
    console.error(message)
    await disconnect()
    process.exit(1)
  }
  // AUD-7-12: optional `--host <expected>` pins the target. If given, a write is
  // refused unless it equals the DATABASE_URL host (host:port). Omitted = old behaviour.
  const idx = process.argv.indexOf("--host")
  if (apply && idx !== -1) {
    const problem = hostPinError(process.argv[idx + 1] ?? "")
    if (problem) {
      console.error(`Refusing to --apply: ${problem}`)
      await disconnect()
      process.exit(1)
    }
  }
}

/** Placeholder `dbHost` returns when DATABASE_URL is missing or unparseable. */
const UNPARSEABLE = "(unparseable DATABASE_URL)"

/**
 * Add the port the pg driver would use when a host has none, so `db` and `db:5432` compare
 * equal. The driver falls back to `PGPORT`, then 5432, for a URL without a port.
 */
function withDefaultPort(hostPort: string): string {
  return /:\d+$/.test(hostPort) ? hostPort : `${hostPort}:${process.env.PGPORT || 5432}`
}

/**
 * Why a `--host` pin must be refused, or null if it matches the DATABASE_URL target.
 * A missing or unparseable DATABASE_URL never matches: the pg adapter would fall back
 * to default connection settings and could reach an unintended database.
 */
function hostPinError(expected: string | undefined): string | null {
  const actual = dbHost(process.env.DATABASE_URL)
  const target = dbTarget(process.env.DATABASE_URL)
  // An empty hostname (e.g. postgresql:///parish) leaves the driver to pick the host from
  // PGHOST or a local socket, so it cannot be verified either.
  if (actual === UNPARSEABLE || actual === "" || actual.startsWith(":")) {
    return "DATABASE_URL is missing or unparseable, or has no host, so no target host can be verified."
  }
  if (!expected || expected.startsWith("--")) {
    return `--host <host:port> is required. Re-run with --host ${actual} if that is the intended target (database ${target}).`
  }
  if (withDefaultPort(expected) !== withDefaultPort(actual)) {
    return `--host ${expected} does not match target host ${actual} (database ${target}).`
  }
  return null
}

/**
 * The `--host <host:port> --apply --yes` flags an operator re-runs a guarded script with,
 * filled in from the current DATABASE_URL so the printed hint works as pasted.
 */
export function applyFlags(): string {
  return `--host ${dbHost(process.env.DATABASE_URL)} --apply --yes`
}

/**
 * AUD-7-12: mandatory `--host <expected>` pin for the encryption / hashing scripts.
 * Exits 1 (after disconnecting) if DATABASE_URL is unusable, `--host` is missing or has
 * no value, or differs from the DATABASE_URL host (host:port; an omitted port means PGPORT, else 5432).
 * Applies to dry runs too: they decrypt rows.
 */
export async function requireHost(disconnect: () => Promise<unknown>): Promise<void> {
  const idx = process.argv.indexOf("--host")
  const problem = hostPinError(idx === -1 ? undefined : process.argv[idx + 1])
  if (problem) {
    console.error(`Refusing to run: ${problem}`)
    await disconnect()
    process.exit(1)
  }
}

/**
 * Build the keyset-paged `where` for a text-column backfill. The `{ not: null }` filter is only valid
 * on nullable columns: Prisma rejects it on a required `String` (e.g. GroupMessage.body).
 * @param cursor - last seen row id (exclusive)
 * @param field - column name
 * @param nullable - whether the column is nullable in schema.prisma
 * @returns Prisma `where` object
 */
export function backfillWhere(cursor: number, field: string, nullable: boolean): Record<string, unknown> {
  return nullable ? { id: { gt: cursor }, [field]: { not: null } } : { id: { gt: cursor } }
}
