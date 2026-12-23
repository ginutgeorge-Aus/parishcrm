import type { Prisma } from "@/lib/generated/prisma/client"

/**
 * Take an advisory lock on a family name until the transaction ends. Serialises concurrent CSV
 * imports of the same family name, so the "did this import create the family?" lookup that precedes
 * the upsert cannot be overtaken by another import committing the same name in between (under READ
 * COMMITTED each statement sees rows committed before it starts, so after the lock the lookup sees
 * the other import's row). A family created outside an import is not covered. The key is a 64-bit
 * hash of the name, so a collision only costs extra serialisation.
 * @param tx the open transaction client
 * @param familyName the family name being imported
 */
export async function lockFamilyImportName(tx: Prisma.TransactionClient, familyName: string): Promise<void> {
  const key = `family-import:${familyName}`
  // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0))` // nosemgrep: crm-no-raw-sql
}
