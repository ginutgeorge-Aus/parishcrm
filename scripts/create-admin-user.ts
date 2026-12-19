import { PrismaClient } from "../src/lib/generated/prisma/client"
import { UserRole } from "../src/lib/generated/prisma/enums"
import { PrismaPg } from "@prisma/adapter-pg"
import bcrypt from "bcryptjs"
import { isDemoEmail, DEMO_DOMAIN_RESERVED } from "../src/lib/demoMode"
import { dbHost } from "./lib/script-helpers"
import { userIdByEmailSql } from "../src/lib/userEmailSql"
import { passwordPolicyError } from "../src/lib/passwordPolicy"

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error("DATABASE_URL not set")

const adapter = new PrismaPg({ connectionString: DATABASE_URL })
const prisma = new PrismaClient({ adapter })

/**
 * Creates a user (ADMIN unless `USER_ROLE` is set) from the required USER_EMAIL / USER_PASSWORD env vars; an existing user is left unchanged.
 * @returns resolves when the user has been written
 */
async function main() {
  // No hardcoded fallbacks: the old hardcoded admin email / admin123 defaults
  // are publicly known seed creds, so running this against prod without
  // env vars would mint a known-credential ADMIN. Require both explicitly.
  const email = process.env.USER_EMAIL?.trim().toLowerCase()
  const password = process.env.USER_PASSWORD
  if (!email || !password) {
    throw new Error("USER_EMAIL and USER_PASSWORD must be set")
  }
  if (isDemoEmail(email)) throw new Error(DEMO_DOMAIN_RESERVED)
  // Same rule as every in-app path that sets a password (AUD-1-10).
  const weak = passwordPolicyError(password)
  if (weak) throw new Error(weak)
  // Cast via the UserRole enum so every role (incl. AUDITOR) is accepted — the
  // old literal union silently dropped AUDITOR, the one role with no seeded user.
  const role = (process.env.USER_ROLE as UserRole) || UserRole.ADMIN

  // Same case-insensitive rule as the app (src/lib/userLookup.ts::isEmailTaken).
  // nosemgrep: crm-no-raw-sql — lower() equality via the shared fragment (not ILIKE)
  const [existing] = await prisma.$queryRaw<{ id: number }[]>(userIdByEmailSql(email))
  if (existing) {
    console.log(`User ${email} already exists (id=${existing.id})`)
    return
  }

  // Show which database is being written so a wrong DATABASE_URL is obvious.
  console.log(`Target database host: ${dbHost(DATABASE_URL)}`)
  const passwordHash = await bcrypt.hash(password, 12)
  // Audit row written directly: src/lib/audit.ts imports server-only prisma, which throws under tsx (AUD-7-08).
  // One transaction: a failed audit insert rolls back the user, so a rerun is not blocked by an unaudited account.
  // userId null = system actor; ids and role only, never the email.
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { email, passwordHash, role, name: email.split("@")[0] },
    })
    await tx.auditLog.create({
      data: { userId: null, action: "USER_CREATED", resourceType: "User", resourceId: created.id, metadata: { role, via: "create-admin-user script" } },
    })
    return created
  })
  console.log(`Created user: ${user.email} (id=${user.id}, role=${user.role})`)
}

// A failure must exit non-zero so setup automation does not report success with no admin (AUD-7-08).
main()
  .catch((e) => { console.error(e); process.exitCode = 1 })
  .finally(() => prisma.$disconnect())
