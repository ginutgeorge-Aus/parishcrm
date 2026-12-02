import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { MEMBERSHIP_RETENTION_MONTHS, membershipRetentionCutoff } from "../src/lib/membershipRetention"
import { purgeMembershipApplicationPii } from "../src/lib/piiPurge"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// MembershipApplication PII retention purge — the counterpart to the
// registration purge. Scrubs the full encrypted payload, signature image,
// email/mobile (+ blind-index hashes), and applicant name for DECIDED
// (APPROVED/REJECTED) applications whose review is older than
// MEMBERSHIP_RETENTION_MONTHS. PENDING applications are never touched.
// Status/review metadata is left intact so the decision audit trail survives.
//
// The rules live in src/lib/piiPurge.ts, shared with the monthly in-app
// scheduler job (AUD-6-17); this script is the manual / dry-run entry point.
// Idempotent via `anonymizedAt`. Dry-run by default; --apply --yes to write.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

async function main() {
  const now = new Date()
  const cutoff = membershipRetentionCutoff(now)
  console.log(`MembershipApplication PII retention purge — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  console.log(
    `Retention window: ${MEMBERSHIP_RETENTION_MONTHS} months — anonymising decided applications reviewed before ${cutoff.toISOString()}`,
  )
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const { applications } = await purgeMembershipApplicationPii(prisma, { now, apply: APPLY, batchSize: BATCH })

  console.log(`${applications} membership application(s) ${APPLY ? "anonymised" : "would be anonymised"}.`)
  console.log(APPLY ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
