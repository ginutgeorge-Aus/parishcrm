// Run with tsx (Playwright's loader cannot import the generated Prisma client).
// Creates one published free event for the registration spec; slug from argv.
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../src/lib/generated/prisma/client"
import { assertSafeDatabaseUrl, loadE2eEnv } from "./env"

loadE2eEnv()
const databaseUrl = assertSafeDatabaseUrl(true)!

const slug = process.argv[2]
if (!slug) throw new Error("usage: tsx e2e/seedEvent.ts <slug>")

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) })
prisma.event
  .create({
    data: {
      title: "E2E Smoke Event",
      slug,
      isPublished: true,
      date: new Date(Date.now() + 30 * 86_400_000),
      ticketTypes: { create: { name: "General", price: 0 } },
    },
  })
  .finally(() => prisma.$disconnect())
