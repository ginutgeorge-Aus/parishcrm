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

/** Case-insensitive marker used to spot intake blocks the splitter could not match (see `leftover`). */
const MARKER = /membership form \(intake\)/i

/** A line buildNotesBlock can write: `Label: value` (labels are configurable) or an indented `  - relative` line. */
const isBlockLine = (l: string) => /^ {2}- /.test(l) || /^[^\s:][^:]*:( .*)?$/.test(l.trimEnd())

/**
 * Split intake blocks out of a notes value. A block is the header line (matched ignoring case and
 * surrounding whitespace) plus the following lines that have a buildNotesBlock shape (`Label: value`,
 * `  - relative`). It ends at a blank line or at the first line of any other shape, so staff text typed
 * directly under a block stays in `notes`. A staff line that itself looks like `Label: value` and has no
 * blank line above it is still taken as part of the block (the label set is configurable).
 * Only the block lines and one adjoining blank separator are removed; the rest is returned byte-for-byte.
 *
 * @param text - decrypted Family.notes
 * @returns the text without the blocks and the blocks in order (header normalised, lines right-trimmed)
 */
export function splitIntakeBlocks(text: string): { rest: string; blocks: string[] } {
  const lines = text.split("\n")
  const isHeader = (l: string) => l.trim().toLowerCase() === HEADER.toLowerCase()
  if (!lines.some(isHeader)) return { rest: text, blocks: [] }
  const removed = new Set<number>()
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!isHeader(lines[i])) continue
    const start = i
    const block = [HEADER]
    while (i + 1 < lines.length && isBlockLine(lines[i + 1])) block.push(lines[++i].trimEnd())
    blocks.push(block.join("\n"))
    for (let k = start; k <= i; k++) removed.add(k)
    const blank = (k: number) => k >= 0 && k < lines.length && !removed.has(k) && lines[k].trim() === ""
    if (blank(start - 1)) removed.add(start - 1)
    else if (blank(i + 1)) removed.add(i + 1)
  }
  const rest = lines.filter((_, k) => !removed.has(k)).join("\n")
  return { rest: rest.trim() === "" ? "" : rest, blocks }
}

/** The slice of the Prisma client the backfill uses, so tsc checks the query shape against the real schema. */
export type IntakeBackfillDb = Pick<PrismaClient, "family">

export type IntakeBackfillResult = { changed: number; scanned: number; unreadable: number; conflicts: number; leftover: number }

/**
 * Walk families that have notes, by id cursor, moving intake blocks into intakeNotes.
 *
 * @param db - Prisma client (or a fake in tests)
 * @param apply - write the moves; otherwise only count
 * @param batch - page size
 * @returns rows moved (or that would be), rows scanned, unreadable rows skipped, rows skipped because they changed mid-run, rows whose notes still contain an unmatched intake header
 */
export async function backfillIntakeNotes(db: IntakeBackfillDb, apply: boolean, batch: number): Promise<IntakeBackfillResult> {
  let afterId = 0
  const result: IntakeBackfillResult = { changed: 0, scanned: 0, unreadable: 0, conflicts: 0, leftover: 0 }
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
      if (MARKER.test(rest)) {
        console.warn(`  Family #${row.id}: an intake header is still in notes (variant the splitter does not match) — check by hand`)
        result.leftover++
      }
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
    const r = await backfillIntakeNotes(prisma, apply, batchSize)
    console.log(`Family.notes: ${r.changed} row(s) ${apply ? "moved" : "would be moved"} (of ${r.scanned} with notes), ${r.unreadable} unreadable skipped, ${r.conflicts} changed mid-run skipped, ${r.leftover} with an unmatched intake header left in notes`)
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
