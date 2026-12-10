import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encrypt, keyIdOf } from "../src/lib/cryptoCore"
import { applyFlags, dbHost, parseScriptArgs, requireConfirmation, requireHost } from "./lib/script-helpers"

// One-time backfill for: PettyCashExpense.payee/description and
// PettyCashReceipt.notes and PettyCashSession.notes (close notes) were written in plaintext before encryption was added
// on all write paths. Encrypt any value not yet `enc:`-prefixed. Idempotent —
// already-encrypted values are skipped (keyIdOf !== null), so it is safe to
// re-run. decrypt() is plaintext-safe, so reads work before and during backfill.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

// Returns the ciphertext for a plaintext value, or null if already encrypted.
function maybeEncrypt(v: string | null): string | null {
  if (typeof v === "string" && v.length > 0 && keyIdOf(v) === null) return encrypt(v)
  return null
}

async function backfillExpenses(): Promise<number> {
  const total = await prisma.pettyCashExpense.count()
  let cursor = 0
  let changed = 0
  let written = 0
  // Page by id cursor (not skip offset) so rows inserted/deleted mid-run cannot shift pages.
  for (;;) {
    const rows = await prisma.pettyCashExpense.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: "asc" }, take: BATCH,
      select: { id: true, payee: true, description: true },
    })
    if (rows.length === 0) break
    const ops = []
    for (const row of rows) {
      const payee = maybeEncrypt(row.payee)
      const description = maybeEncrypt(row.description)
      if (payee !== null || description !== null) {
        changed++
        if (APPLY) {
          ops.push(prisma.pettyCashExpense.updateMany({
            where: { id: row.id, payee: row.payee, description: row.description },
            data: { ...(payee !== null && { payee }), ...(description !== null && { description }) },
          }))
        }
      }
    }
    if (ops.length) written += (await prisma.$transaction(ops)).reduce((n, r) => n + r.count, 0)
    cursor = rows[rows.length - 1].id
  }
  if (APPLY) {
    console.log(`pettyCashExpense.payee/description: ${written} row(s) encrypted, ${changed - written} skipped (edited since read; re-run) (of ${total})`)
  } else {
    console.log(`pettyCashExpense.payee/description: ${changed} row(s) would be encrypted (of ${total})`)
  }
  return changed
}

async function backfillReceipts(): Promise<number> {
  const total = await prisma.pettyCashReceipt.count({ where: { notes: { not: null } } })
  let cursor = 0
  let changed = 0
  let written = 0
  for (;;) {
    const rows = await prisma.pettyCashReceipt.findMany({
      where: { notes: { not: null }, id: { gt: cursor } },
      orderBy: { id: "asc" }, take: BATCH,
      select: { id: true, notes: true },
    })
    if (rows.length === 0) break
    const ops = []
    for (const row of rows) {
      const notes = maybeEncrypt(row.notes)
      if (notes !== null) {
        changed++
        if (APPLY) ops.push(prisma.pettyCashReceipt.updateMany({ where: { id: row.id, notes: row.notes }, data: { notes } }))
      }
    }
    if (ops.length) written += (await prisma.$transaction(ops)).reduce((n, r) => n + r.count, 0)
    cursor = rows[rows.length - 1].id
  }
  if (APPLY) {
    console.log(`pettyCashReceipt.notes: ${written} row(s) encrypted, ${changed - written} skipped (edited since read; re-run) (of ${total} with notes)`)
  } else {
    console.log(`pettyCashReceipt.notes: ${changed} row(s) would be encrypted (of ${total} with notes)`)
  }
  return changed
}

/**
 * Encrypts plaintext PettyCashSession.notes (close notes written before closeSession encrypted them, #934).
 * Idempotent: `enc:` values are skipped; each write is guarded on the value read.
 * @returns number of rows that needed (or, with --apply, got) encryption
 */
async function backfillSessions(): Promise<number> {
  const total = await prisma.pettyCashSession.count({ where: { notes: { not: null } } })
  let cursor = 0
  let changed = 0
  let written = 0
  for (;;) {
    const rows = await prisma.pettyCashSession.findMany({
      where: { notes: { not: null }, id: { gt: cursor } },
      orderBy: { id: "asc" }, take: BATCH,
      select: { id: true, notes: true },
    })
    if (rows.length === 0) break
    const ops = []
    for (const row of rows) {
      const notes = maybeEncrypt(row.notes)
      if (notes !== null) {
        changed++
        if (APPLY) ops.push(prisma.pettyCashSession.updateMany({ where: { id: row.id, notes: row.notes }, data: { notes } }))
      }
    }
    if (ops.length) written += (await prisma.$transaction(ops)).reduce((n, r) => n + r.count, 0)
    cursor = rows[rows.length - 1].id
  }
  if (APPLY) {
    console.log(`pettyCashSession.notes: ${written} row(s) encrypted, ${changed - written} skipped (edited since read; re-run) (of ${total} with notes)`)
  } else {
    console.log(`pettyCashSession.notes: ${changed} row(s) would be encrypted (of ${total} with notes)`)
  }
  return changed
}

async function main() {
  console.log(`Encrypting plaintext petty-cash fields — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  await requireHost(() => prisma.$disconnect())
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  await backfillExpenses()
  await backfillReceipts()
  await backfillSessions()

  console.log(APPLY ? "Done." : `Dry run complete. Re-run with ${applyFlags()} to write.`)
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
