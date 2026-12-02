import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { DECRYPTION_ERROR_PLACEHOLDER, hmacBankPayee, safeDecrypt } from "../src/lib/cryptoCore"
import { buildRulesFromHistory, ruleKeyText, SEED_DEFAULT_MAX_RULES, SEED_MIN_ROWS, SEED_MIN_SHARE, splitIndexFromNotes, type HistoryRow } from "../src/lib/bankRules"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// Seed BankImportRule from past bank-imported transactions so the import review
// pre-fills category and member from day one. Counting only, no model: a payee
// becomes a rule when one category holds >= 80% of >= 2 of its rows.
//
//   npx tsx scripts/seed-bank-import-rules.ts                  dry run
//   npx tsx scripts/seed-bank-import-rules.ts --show-skipped   also list skipped payees
//   npx tsx scripts/seed-bank-import-rules.ts --max-rules=N    cap rules created (default 500, most-used payees win)
//   npx tsx scripts/seed-bank-import-rules.ts --apply --yes    write (never overwrites a rule that exists)
//
// The dry run prints payee text from the (decrypted) ledger: run it where that
// is acceptable and do not paste the output into public issues or PRs.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()
const SHOW_SKIPPED = process.argv.includes("--show-skipped")
const COVERAGE_MONTHS = 12
const MAX_RULES = parseMaxRules()

function parseMaxRules(): number {
  // Absent option -> default; a supplied `--max-rules` without `=N` is an error, not a silent default.
  const arg = process.argv.find((a) => a === "--max-rules" || a.startsWith("--max-rules="))
  if (arg === undefined) return SEED_DEFAULT_MAX_RULES
  const n = arg.startsWith("--max-rules=") && arg.length > "--max-rules=".length ? Number(arg.slice("--max-rules=".length)) : NaN
  if (!Number.isInteger(n) || n < 1) {
    console.error("--max-rules must be a positive integer")
    process.exit(1)
  }
  return n
}

async function loadHistory(): Promise<{ rows: HistoryRow[]; recent: HistoryRow[] }> {
  const since = new Date()
  since.setMonth(since.getMonth() - COVERAGE_MONTHS)
  const rows: HistoryRow[] = []
  const recent: HistoryRow[] = []
  let afterId = 0
  while (true) {
    const page = await prisma.transaction.findMany({
      // Bank-imported lines only; petty-cash transfer legs (XFER_OUT_) are not payees.
      where: { id: { gt: afterId }, bankRef: { not: null }, NOT: { bankRef: { startsWith: "XFER_OUT_" } } },
      orderBy: { id: "asc" },
      take: BATCH * 10,
      select: { id: true, date: true, type: true, description: true, accountId: true, familyId: true, personId: true, notes: true },
    })
    if (page.length === 0) break
    for (const t of page) {
      afterId = t.id
      // safeDecrypt returns a placeholder instead of throwing: never learn from it.
      const description = safeDecrypt(t.description)
      if (description === DECRYPTION_ERROR_PLACEHOLDER) continue
      const notes = t.notes ? safeDecrypt(t.notes) : null
      // Unreadable non-null notes hide the split parent identity: skip rather than count as a plain row.
      if (notes === DECRYPTION_ERROR_PLACEHOLDER) continue
      const splitIndex = splitIndexFromNotes(notes)
      const row: HistoryRow = { type: t.type, description, accountId: t.accountId, familyId: t.familyId, personId: t.personId, splitIndex }
      rows.push(row)
      if (t.date >= since) recent.push(row)
    }
  }
  return { rows, recent }
}

async function main() {
  console.log(`Seeding bank import rules — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const { rows, recent } = await loadHistory()
  const { rules, skipped, truncated } = buildRulesFromHistory(rows, MAX_RULES)
  const ruleKeys = new Set(rules.map((r) => r.keyText))
  const covered = recent.filter((r) => {
    const k = ruleKeyText(r.type, r.description)
    return k !== null && ruleKeys.has(k)
  }).length

  console.log(`History rows read: ${rows.length}`)
  console.log(`Rules (>= ${SEED_MIN_ROWS} rows, >= ${SEED_MIN_SHARE * 100}% one category): ${rules.length}`)
  console.log(`Cap: --max-rules=${MAX_RULES}${truncated > 0 ? `; ${truncated} lower-volume rule(s) truncated (raise --max-rules to keep them)` : "; not reached"}`)
  console.log(`Skipped payees: ${skipped.length} (${skipped.filter((s) => s.reason === "mixed-category").length} mixed-category, ${skipped.filter((s) => s.reason === "too-few-rows").length} too-few-rows)`)
  console.log(
    `Coverage of last ${COVERAGE_MONTHS} months: ${covered} of ${recent.length} rows (${recent.length ? Math.round((covered / recent.length) * 100) : 0}%)` +
      " — in-sample, so an upper bound for the next import",
  )
  if (SHOW_SKIPPED) {
    for (const s of skipped.filter((x) => x.reason === "mixed-category").sort((a, b) => b.rows - a.rows).slice(0, 50)) {
      console.log(`  mixed (${s.rows} rows): ${s.keyText}`)
    }
  }

  if (APPLY && rules.length > 0) {
    const { count } = await prisma.bankImportRule.createMany({
      data: rules.map((r) => ({
        keyHash: hmacBankPayee(r.keyText),
        type: r.type,
        accountId: r.accountId,
        familyId: r.familyId,
        personId: r.personId,
        hits: r.rows,
      })),
      skipDuplicates: true,
    })
    console.log(`Created ${count} rule(s); ${rules.length - count} already existed and were left alone.`)
  }

  console.log(APPLY ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
