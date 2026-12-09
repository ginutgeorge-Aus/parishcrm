// Run with tsx. Deletes the seeded event(s) (registrations and tickets cascade)
// and the transactions the e2e specs created.
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../src/lib/generated/prisma/client"
import { safeDecrypt } from "../src/lib/cryptoCore"
import { assertSafeDatabaseUrl, loadE2eEnv } from "./env"

loadE2eEnv()
const databaseUrl = assertSafeDatabaseUrl(true)!

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) })

async function main() {
  await prisma.event.deleteMany({ where: { slug: { startsWith: "e2e-smoke-" } } })
  // Transaction descriptions are encrypted at rest, so a SQL prefix match cannot find them. The
  // spec posts a fixed 12.34 row: narrow on that, decrypt, and delete only marker matches.
  const candidates = await prisma.transaction.findMany({
    where: { amount: "12.34" },
    select: { id: true, description: true },
  })
  const ids = candidates.filter((t) => safeDecrypt(t.description).startsWith("E2E smoke tx ")).map((t) => t.id)
  if (ids.length) await prisma.transaction.deleteMany({ where: { id: { in: ids } } })
}
main().finally(() => prisma.$disconnect())
