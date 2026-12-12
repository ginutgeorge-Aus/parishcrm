import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encrypt, keyIdOf } from "../src/lib/cryptoCore"
import { applyFlags, dbHost, parseScriptArgs, requireConfirmation, requireHost } from "./lib/script-helpers"

// One-time backfill for: Registration.email and Registration.phone were
// written in plaintext (public event sign-ups) before encryption was added on
// the register write path. Encrypt any row whose value is not yet `enc:`-
// prefixed. Idempotent — already-encrypted rows are skipped, so it is safe to
// re-run.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

async function main() {
  console.log(`Encrypting plaintext Registration.email / Registration.phone — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  await requireHost(() => prisma.$disconnect())
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const total = await prisma.registration.count()
  let done = 0
  let changedEmail = 0
  let changedPhone = 0
  let writtenEmail = 0
  let writtenPhone = 0
  while (done < total) {
    const rows = await prisma.registration.findMany({
      orderBy: { id: "asc" },
      skip: done,
      take: BATCH,
      select: { id: true, email: true, phone: true },
    })
    // Batch this page's updates into one transaction: a crash leaves a clean
    // page boundary (each page is all-or-nothing) and avoids one round-trip per
    // row. Re-running resumes safely since encrypted rows are skipped.
    const ops = []
    const opFields: { email: boolean; phone: boolean }[] = []
    for (const row of rows) {
      // keyIdOf returns a key id for `enc:`-prefixed values, null for plaintext.
      const data: { email?: string; phone?: string } = {}
      if (typeof row.email === "string" && keyIdOf(row.email) === null) {
        data.email = encrypt(row.email)
        changedEmail++
      }
      if (typeof row.phone === "string" && keyIdOf(row.phone) === null) {
        data.phone = encrypt(row.phone)
        changedPhone++
      }
      if (APPLY && (data.email || data.phone)) {
        ops.push(prisma.registration.updateMany({ where: { id: row.id, email: row.email, phone: row.phone }, data }))
        opFields.push({ email: data.email !== undefined, phone: data.phone !== undefined })
      }
    }
    if (ops.length) {
      // updateMany count is 0 when the row changed since it was read (guarded where).
      const results = await prisma.$transaction(ops)
      results.forEach((r, i) => {
        if (opFields[i].email) writtenEmail += r.count
        if (opFields[i].phone) writtenPhone += r.count
      })
    }
    done += rows.length
  }

  if (APPLY) {
    console.log(`registration.email: ${writtenEmail} row(s) encrypted, ${changedEmail - writtenEmail} skipped (edited since read; re-run)`)
    console.log(`registration.phone: ${writtenPhone} row(s) encrypted, ${changedPhone - writtenPhone} skipped (edited since read; re-run)`)
  } else {
    console.log(`registration.email: ${changedEmail} row(s) would be encrypted`)
    console.log(`registration.phone: ${changedPhone} row(s) would be encrypted`)
  }
  console.log(APPLY ? "Done." : `Dry run complete. Re-run with ${applyFlags()} to write.`)
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
