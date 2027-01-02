import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { isP2002 } from "../src/lib/validation"
import { hasPlaintextImportKey, hashStoredImportKey } from "../src/lib/pettyCashImportKey"
import { assertV1KeyMatches } from "./lib/v1-key-check"
import { applyFlags, dbHost, parseScriptArgs, requireConfirmation, requireHost } from "./lib/script-helpers"

// One-off backfill: PettyCashReceipt/PettyCashExpense.importKey values written
// by older versions end in the payee/donor text. This replaces that text with
// its keyed digest, the form the current app writes.
//
//   npx tsx scripts/hash-pettycash-importkey.ts --host <host:port>                # dry run (default)
//   npx tsx scripts/hash-pettycash-importkey.ts --host <host:port> --apply --yes  # write
//
// RUN ONLY AFTER the new app version is deployed: an older app cannot match the
// digests, so re-importing a CSV would add its rows again. The new app matches
// both forms, so it can stay live while this runs. Idempotent; each write is
// conditional on the value read; a unique collision is skipped and reported;
// keys are never printed (they hold names). Needs the app's ENCRYPTION_KEY(_V1):
// --apply refuses to write unless it matches the database's.

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

type Row = { id: number; importKey: string }
type Delegate = { findMany(args: unknown): Promise<unknown[]> }
type KeyDelegate = Delegate & {
  updateMany(args: { where: { id: number; importKey: string }; data: { importKey: string } }): Promise<{ count: number }>
}
type Opts = { receipts?: KeyDelegate; expenses?: KeyDelegate; delegate?: Delegate; people?: Delegate; apply?: boolean; batchSize?: number }
type Result = { changed: number; conflicts: number; collisions: number }

let prismaClient: PrismaClient | undefined
/** Lazily-built Prisma client, so importing this module never connects. */
function prisma(): PrismaClient {
  prismaClient ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
  return prismaClient
}

/** Keyset-page over the rows of one table that carry an importKey. */
async function* pages(table: Delegate, batchSize: number): AsyncGenerator<Row[]> {
  let lastId = 0
  for (;;) {
    const rows = (await table.findMany({
      where: { id: { gt: lastId }, importKey: { not: null } },
      orderBy: { id: "asc" },
      take: batchSize,
      select: { id: true, importKey: true },
    })) as Row[]
    if (rows.length === 0) return
    lastId = rows[rows.length - 1].id
    yield rows
    if (rows.length < batchSize) return
  }
}

/**
 * Count rows whose importKey still holds plaintext text (key-free), for the audit.
 *
 * @param table - PettyCashReceipt or PettyCashExpense delegate
 * @param batchSize - rows read per page
 * @returns how many remain and up to 5 of their ids
 */
export async function countPlaintextImportKeys(table: Delegate, batchSize = 500): Promise<{ count: number; sampleIds: number[] }> {
  let count = 0
  const sampleIds: number[] = []
  for await (const rows of pages(table, batchSize)) {
    for (const row of rows.filter((r) => hasPlaintextImportKey(r.importKey))) {
      count++
      if (sampleIds.length < 5) sampleIds.push(row.id)
    }
  }
  return { count, sampleIds }
}

/**
 * Rewrite every legacy importKey in both petty-cash tables.
 *
 * @param opts - test seams: delegates, apply (defaults from argv), batchSize
 * @returns rows (that would be) rewritten, changed-under-us rows, unique collisions
 */
export async function hashImportKeys(opts: Opts = {}): Promise<Result> {
  const apply = opts.apply ?? APPLY
  const batchSize = opts.batchSize ?? BATCH
  const tables: [string, KeyDelegate][] = [
    ["PettyCashReceipt", opts.receipts ?? (prisma().pettyCashReceipt as unknown as KeyDelegate)],
    ["PettyCashExpense", opts.expenses ?? (prisma().pettyCashExpense as unknown as KeyDelegate)],
  ]
  const result: Result = { changed: 0, conflicts: 0, collisions: 0 }
  let keyChecked = false
  for (const [name, table] of tables) {
    for await (const rows of pages(table, batchSize)) {
      for (const row of rows.filter((r) => hasPlaintextImportKey(r.importKey))) {
        if (!apply) {
          result.changed++
          continue
        }
        if (!keyChecked) {
          await assertV1KeyMatches(
            opts.delegate ?? (prisma().transaction as unknown as Delegate),
            opts.people ?? (prisma().person as unknown as Delegate),
          )
          keyChecked = true
        }
        try {
          const { count } = await table.updateMany({
            where: { id: row.id, importKey: row.importKey },
            data: { importKey: hashStoredImportKey(row.importKey) },
          })
          if (count === 1) result.changed++
          else {
            result.conflicts++
            console.warn(`${name} #${row.id}: changed concurrently — skipped (re-run)`)
          }
        } catch (e) {
          if (!isP2002(e)) throw e
          result.collisions++
          console.warn(`${name} #${row.id}: its hashed importKey already exists — skipped (review by hand)`)
        }
      }
    }
  }
  console.log(
    `importKey: ${result.changed} row(s) ${apply ? "hashed" : "would be hashed"}` +
      (result.conflicts ? `, ${result.conflicts} skipped (changed concurrently)` : "") +
      (result.collisions ? `, ${result.collisions} skipped (hashed twin exists)` : ""),
  )
  return result
}

/** CLI entry: dry run unless `--apply --yes`; non-zero exit when any row was skipped. */
async function main() {
  console.log(`Hashing payee/donor text in petty-cash importKey — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  await requireHost(() => prisma().$disconnect())
  await requireConfirmation(APPLY, CONFIRMED, () => prisma().$disconnect())
  const { conflicts, collisions } = await hashImportKeys()
  console.log(APPLY ? "Done. Re-run (dry run) and audit-data-integrity to confirm 0 rows remain." : `Dry run complete. Re-run with ${applyFlags()} to write.`)
  await prisma().$disconnect()
  if (conflicts > 0 || collisions > 0) process.exit(1)
}

// Run only as a CLI: audit-data-integrity and tests import this module.
if (process.argv[1]?.endsWith("hash-pettycash-importkey.ts")) {
  main().catch(async (e) => {
    // Name/code only: a Prisma error message can echo the importKey.
    console.error("Backfill failed", { name: e instanceof Error ? e.name : typeof e, code: (e as { code?: unknown } | null)?.code })
    if (e instanceof Error && e.message.startsWith("Key check failed")) console.error(e.message)
    await prisma().$disconnect()
    process.exit(1)
  })
}
