// Run with tsx. Deletes the seeded event(s) (registrations and tickets cascade)
// and the transactions the e2e specs created, matched by their e2e markers.
import "dotenv/config"
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../src/lib/generated/prisma/client"

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) })
async function main() {
  await prisma.event.deleteMany({ where: { slug: { startsWith: "e2e-smoke-" } } })
  await prisma.transaction.deleteMany({ where: { description: { startsWith: "E2E smoke tx " } } })
}
main().finally(() => prisma.$disconnect())
