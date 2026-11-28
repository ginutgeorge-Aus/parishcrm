import type { Prisma } from "@/lib/generated/prisma/client"

/**
 * Take a per-family advisory lock until the transaction ends. Serialises concurrent submits
 * for one family so the PENDING check-then-insert in submitFamilyUpdate cannot race
 * (row locks can't help: the second PENDING row doesn't exist yet). A single-bigint key
 * (the plain family id, an int4) never clashes with the two-int4 keys of accountingLock or
 * the (year * 2^31 + personId) keys of the Sunday School enrolment lock.
 * @param tx the open transaction client
 * @param familyId the family whose submissions are serialised
 */
export async function lockFamilySubmissions(tx: Prisma.TransactionClient, familyId: number): Promise<void> {
  // nosemgrep: crm-no-raw-sql — advisory lock; Prisma has no locking API
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${String(familyId)}::bigint)` // nosemgrep: crm-no-raw-sql
}

/**
 * For a family merge: take the submission lock of both families (ascending id, so two
 * opposite merges cannot deadlock), then count the source's PENDING submissions. A submit
 * that slipped in after the merge preview either committed before the lock (counted here)
 * or waits for the merge and then finds its family gone, so the target never ends up with
 * two PENDING submissions. Take this before any row lock on the families.
 * @param tx the open transaction client
 * @param sourceId family being merged away
 * @param targetId surviving family
 * @returns the source family's PENDING submission count
 */
export async function lockMergeSubmissions(
  tx: Prisma.TransactionClient,
  sourceId: number,
  targetId: number,
): Promise<number> {
  for (const id of [sourceId, targetId].sort((a, b) => a - b)) await lockFamilySubmissions(tx, id)
  return tx.familyUpdateSubmission.count({ where: { familyId: sourceId, status: "PENDING" } })
}
