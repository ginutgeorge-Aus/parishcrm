import * as dotenv from "dotenv"
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: ".env.local" })
  dotenv.config()
}

import { PrismaClient } from "../src/lib/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { RETENTION_MONTHS, retentionCutoff } from "../src/lib/registrationRetention"
import { purgeRegistrationPii } from "../src/lib/piiPurge"
import { dbHost, parseScriptArgs, requireConfirmation } from "./lib/script-helpers"

// Registration PII retention purge. The Australian Privacy Act expects
// data minimisation: once an event is well past, the PII collected to run it
// (encrypted email/phone, registrant + attendee names, custom answers) must not
// be kept. This scrubs those fields on registrations for events that ended
// more than RETENTION_MONTHS ago, while leaving the financial aggregates
// accounting needs untouched. Also scrubs the same events' Waitlist rows and
// CheckoutSession payloads, and deletes reminder rows of anonymised
// registrations (AUD-4-07).
//
// The rules live in src/lib/piiPurge.ts, shared with the monthly in-app
// scheduler job (AUD-6-17); this script is the manual / dry-run entry point.
// Idempotent: each table's own `anonymizedAt` is set on scrub and excluded
// from its query. Dry-run by default; --apply --yes to write.

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const { apply: APPLY, confirmed: CONFIRMED, batchSize: BATCH } = parseScriptArgs()

async function main() {
  const now = new Date()
  const cutoff = retentionCutoff(now)
  console.log(`Registration PII retention purge — ${APPLY ? "APPLY" : "DRY RUN"}`)
  console.log(`Target DB host: ${dbHost(process.env.DATABASE_URL)}`)
  console.log(`Retention window: ${RETENTION_MONTHS} months — anonymising events ended before ${cutoff.toISOString()}`)
  await requireConfirmation(APPLY, CONFIRMED, () => prisma.$disconnect())

  const r = await purgeRegistrationPii(prisma, { now, apply: APPLY, batchSize: BATCH })
  const verb = APPLY ? "anonymised" : "would be anonymised"
  console.log(`Events past retention: ${r.pastEvents}`)
  if (r.pastEvents === 0) {
    console.log("Nothing to purge.")
  } else {
    console.log(`${r.registrations} registration(s) and ${r.attendees} attendee(s) ${verb}.`)
    console.log(`${r.orphanReminders} reminder row(s) of already-anonymised registrations ${APPLY ? "deleted" : "would be deleted"}.`)
    console.log(`${r.waitlist} waitlist entr${r.waitlist === 1 ? "y" : "ies"} ${verb}.`)
    console.log(`${r.checkouts} checkout session(s) ${verb}.`)
    console.log(APPLY ? "Done." : "Dry run complete. Re-run with --apply --yes to write.")
  }
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
