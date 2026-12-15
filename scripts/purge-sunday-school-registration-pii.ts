import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import {
  SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS, sundaySchoolRegistrationCutoff,
} from "../src/lib/sundaySchoolRegistrationRetention"
import { purgeSundaySchoolRegistrationPii } from "../src/lib/piiPurge"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// SundaySchoolRegistration PII retention purge — the manual counterpart to the
// monthly in-app job, for instances running with IN_APP_CRON=false. Scrubs the
// encrypted payload (children's dates of birth, health notes, emergency
// contact), parent email/mobile (+ blind-index hashes), parent name and review
// note of DECIDED (APPROVED/REJECTED) registrations reviewed more than
// SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS ago. PENDING rows are never
// touched; status/reviewer/review date/linked family stay as the decision trail.
//
// The rules live in src/lib/piiPurge.ts, shared with the in-app scheduler job.
// Idempotent via `anonymizedAt`. Dry-run by default; --apply --yes to write.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

/** Print the plan, confirm when applying, run the shared purge and report the count. */
async function main() {
  const now = new Date()
  const cutoff = sundaySchoolRegistrationCutoff(now)
  console.log(`SundaySchoolRegistration PII retention purge — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  console.log(
    `Retention window: ${SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS} months — anonymising decided registrations reviewed before ${cutoff.toISOString()}`,
  )
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const { registrations } = await purgeSundaySchoolRegistrationPii(prisma, { now, apply: APPLY, batchSize: BATCH })

  console.log(`${registrations} Sunday School registration(s) ${APPLY ? "anonymised" : "would be anonymised"}.`)
  console.log(APPLY ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
