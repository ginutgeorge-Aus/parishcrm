import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { VENUE_TEXT_RETENTION_MONTHS, venueTextRetentionCutoff } from "../src/lib/venueRetention"
import { purgeVenueUsageText } from "../src/lib/piiPurge"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// VenueUsage free-text retention purge (AUD-4-35). Blanks purpose/notes on bookings dated more than
// VENUE_TEXT_RETENTION_MONTHS ago. The rules live in src/lib/piiPurge.ts, shared with the monthly in-app
// scheduler job; this script is the manual / dry-run entry point. Idempotent (blank rows are not matched).
// Dry-run by default; --apply --yes to write.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED } = parseScriptArgs()

/** Runs the purge (dry run unless --apply --yes) and prints the count. */
async function main() {
  const now = new Date()
  console.log(`VenueUsage text retention purge — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  console.log(`Retention window: ${VENUE_TEXT_RETENTION_MONTHS} months — blanking purpose/notes on bookings dated before ${venueTextRetentionCutoff(now).toISOString()}`)
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const { rows } = await purgeVenueUsageText(prisma, { now, apply: APPLY })

  console.log(`${rows} booking(s) ${APPLY ? "blanked" : "would be blanked"}.`)
  console.log(APPLY ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
