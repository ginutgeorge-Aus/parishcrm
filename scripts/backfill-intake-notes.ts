import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { decrypt, encrypt } from "../src/lib/cryptoCore"
import { applyFlags, dbHost, parseScriptArgs, requireConfirmation, requireHost } from "./lib/script-helpers"

// One-time backfill for #1254: membership intakes used to append the
// "--- Membership form (intake) ---" block (buildNotesBlock, src/lib/membership.ts)
// to Family.notes, which VIEWER roles can read. New intakes write it to the
// staff-only Family.intakeNotes. This moves every legacy block across.
//
// Idempotent: once the blocks are gone from `notes`, a family has nothing to
// move and is skipped. A family whose `notes` or `intakeNotes` cannot be
// decrypted is skipped and counted, never overwritten. The write is guarded on
// the exact stored `notes` and `intakeNotes`, so a concurrent edit wins and the
// row is picked up by a re-run.

const HEADER = "--- Membership form (intake) ---"

/**
 * Split intake blocks out of a notes value. A block is the header line through
 * the line before the next blank line (or the end of the text), which is how
 * buildNotesBlock writes it (its lines are never blank).
 *
 * @param text - decrypted Family.notes
 * @returns the text without the blocks (blank-line runs collapsed, trimmed) and the blocks in order
 */
export function splitIntakeBlocks(text: string): { rest: string; blocks: string[] } {
  const lines = text.split("\n")
  if (!lines.some((l) => l.trimEnd() === HEADER)) return { rest: text, blocks: [] }
  const kept: string[] = []
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimEnd() !== HEADER) {
      kept.push(lines[i])
      continue
    }
    const block = [lines[i].trimEnd()]
    while (i + 1 < lines.length && lines[i + 1].trim() !== "") block.push(lines[++i].trimEnd())
    blocks.push(block.join("\n"))
  }
  const rest = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  return { rest, blocks }
}

/** Minimal Prisma surface the backfill uses (lets the test pass a fake). */
export type IntakeBackfillDb = {
  family: {
    findMany(args: {
      where: { id: { gt: number }; notes: { not: null } }
      orderBy: { id: "asc" }
      take: number
      select: { id: true; notes: true; intakeNotes: true }
    }): Promise<{ id: number; notes: string | null; intakeNotes: string | null }[]>
    updateMany(args: {
      where: { id: number; notes: string; intakeNotes: string | null }
      data: { notes: string | null; intakeNotes: string }
    }): Promise<{ count: number }>
  }
}

export type IntakeBackfillResult = { changed: number; scanned: number; unreadable: number; conflicts: number }

/**
 * Walk families that have notes, by id cursor, moving intake blocks into intakeNotes.
 *
 * @param db - Prisma client (or a fake in tests)
 * @param apply - write the moves; otherwise only count
 * @param batch - page size
 * @returns rows moved (or that would be), rows scanned, unreadable rows skipped, rows skipped because they changed mid-run
 */
export async function backfillIntakeNotes(db: IntakeBackfillDb, apply: boolean, batch: number): Promise<IntakeBackfillResult> {
  let afterId = 0
  const result: IntakeBackfillResult = { changed: 0, scanned: 0, unreadable: 0, conflicts: 0 }
  while (true) {
    const rows = await db.family.findMany({
      where: { id: { gt: afterId }, notes: { not: null } },
      orderBy: { id: "asc" },
      take: batch,
      select: { id: true, notes: true, intakeNotes: true },
    })
    if (rows.length === 0) break
    for (const row of rows) {
      afterId = row.id
      if (!row.notes) continue
      result.scanned++
      let plainNotes: string
      let plainIntake = ""
      try {
        plainNotes = decrypt(row.notes)
        if (row.intakeNotes) plainIntake = decrypt(row.intakeNotes)
      } catch {
        console.warn(`  Family #${row.id}: notes or intakeNotes could not be decrypted — skipped`)
        result.unreadable++
        continue
      }
      const { rest, blocks } = splitIntakeBlocks(plainNotes)
      if (blocks.length === 0) continue
      if (!apply) {
        result.changed++
        continue
      }
      const intake = [plainIntake, ...blocks].filter(Boolean).join("\n\n")
      const { count } = await db.family.updateMany({
        where: { id: row.id, notes: row.notes, intakeNotes: row.intakeNotes },
        data: { notes: rest ? encrypt(rest) : null, intakeNotes: encrypt(intake) },
      })
      if (count === 1) result.changed++
      else result.conflicts++
    }
  }
  if (result.conflicts > 0) console.warn(`  ${result.conflicts} row(s) changed during the backfill — skipped (re-run to pick them up)`)
  return result
}

/** CLI entry: dry run by default, `--apply --yes` to write. */
async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
  const prisma = new PrismaClient({ adapter })
  const { apply, confirmed, batchSize } = parseScriptArgs()
  try {
    console.log(`Moving intake blocks from Family.notes to Family.intakeNotes — ${apply ? "APPLY" : "DRY RUN"}`)
    console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
    await requireHost(() => prisma.$disconnect())
    await requireConfirmation(apply, confirmed, () => prisma.$disconnect())
    const r = await backfillIntakeNotes(prisma as unknown as IntakeBackfillDb, apply, batchSize)
    console.log(`Family.notes: ${r.changed} row(s) ${apply ? "moved" : "would be moved"} (of ${r.scanned} with notes), ${r.unreadable} unreadable skipped, ${r.conflicts} changed mid-run skipped`)
    console.log(apply ? "Done." : `Dry run complete. Re-run with ${applyFlags()} to write.`)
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
