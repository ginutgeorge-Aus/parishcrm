import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encrypt, keyIdOf } from "../src/lib/cryptoCore"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// One-time backfill (#934 item 6): PettyCashSession.notes (the variance note
// entered at close) was stored in plaintext on sessions closed before close
// notes were encrypted. Encrypt any CLOSED-session note not yet `enc:`-prefixed.
// Idempotent: already-encrypted values are skipped (keyIdOf !== null), and each
// write is conditional on the plaintext it read, so a concurrent change is never
// overwritten. decrypt() is plaintext-safe, so reads work before and during the run.

/** Minimal Prisma surface the backfill uses (lets the test pass a fake). */
export type CloseNotesDb = {
  pettyCashSession: {
    findMany(args: {
      where: { id: { gt: number }; status: "CLOSED"; notes: { not: null } }
      orderBy: { id: "asc" }
      take: number
      select: { id: true; notes: true }
    }): Promise<{ id: number; notes: string | null }[]>
    updateMany(args: {
      where: { id: number; status: "CLOSED"; notes: string }
      data: { notes: string }
    }): Promise<{ count: number }>
  }
}

/**
 * Ciphertext for a plaintext note, or null when blank or already encrypted.
 *
 * @param v - stored notes value
 * @returns ciphertext to write, or null to skip
 */
export function encryptIfPlaintext(v: string | null): string | null {
  if (typeof v === "string" && v.length > 0 && keyIdOf(v) === null) return encrypt(v)
  return null
}

/**
 * Walk CLOSED sessions with notes by id cursor (same in dry run and apply, so
 * dry run cannot loop) and encrypt plaintext notes.
 *
 * @param db - Prisma client (or a fake in tests)
 * @param apply - write the ciphertext; otherwise only count
 * @param batch - page size
 * @returns rows changed (or that would change), rows skipped by the guard, rows scanned
 */
export async function backfillCloseNotes(
  db: CloseNotesDb,
  apply: boolean,
  batch: number,
): Promise<{ changed: number; skipped: number; scanned: number }> {
  let afterId = 0
  let changed = 0
  let skipped = 0
  let scanned = 0
  while (true) {
    const rows = await db.pettyCashSession.findMany({
      where: { id: { gt: afterId }, status: "CLOSED", notes: { not: null } },
      orderBy: { id: "asc" },
      take: batch,
      select: { id: true, notes: true },
    })
    if (rows.length === 0) break
    for (const row of rows) {
      afterId = row.id
      scanned++
      const notes = encryptIfPlaintext(row.notes)
      if (notes === null) continue
      if (!apply) {
        changed++
        continue
      }
      const { count } = await db.pettyCashSession.updateMany({
        where: { id: row.id, status: "CLOSED", notes: row.notes as string },
        data: { notes },
      })
      if (count === 1) changed++
      else skipped++
    }
  }
  return { changed, skipped, scanned }
}

/** CLI entry: dry run by default, `--apply --yes` to write. */
async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
  const prisma = new PrismaClient({ adapter })
  const { apply, confirmed, batchSize } = parseScriptArgs()
  try {
    console.log(`Encrypting plaintext petty-cash close notes — ${apply ? "APPLY" : "DRY RUN"}`)
    console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
    await requireConfirmation(apply, confirmed, () => prisma.$disconnect())
    const { changed, skipped, scanned } = await backfillCloseNotes(prisma as unknown as CloseNotesDb, apply, batchSize)
    console.log(`PettyCashSession.notes: ${changed} row(s) ${apply ? "encrypted" : "would be encrypted"} (of ${scanned} closed with notes)`)
    if (skipped > 0) console.warn(`  ${skipped} row(s) changed during the run — skipped; re-run to finish`)
    console.log(apply ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  } finally {
    await prisma.$disconnect()
  }
}

// Jest sets NODE_ENV=test; skip the auto-run so the module can be imported.
if (process.env.NODE_ENV !== "test") {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
