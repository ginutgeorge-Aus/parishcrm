import type { Prisma } from "@/lib/generated/prisma/client"

/**
 * Giving/receipt rows whose FK to Person/Family is SET NULL on delete: removing
 * the parent would silently sever the donor link. One shared count so
 * `deletePerson` and `deleteFamily` block on the same set (AUD-5-02).
 * Run inside the delete's transaction so a concurrent insert conflicts.
 */
export async function countLinkedGivingTx(
  tx: Prisma.TransactionClient,
  scope: { personId: number } | { familyId: number },
): Promise<{ transactions: number; receipts: number }> {
  const byPerson = "personId" in scope
  const receiptWhere = byPerson ? { personId: scope.personId } : { person: { familyId: scope.familyId } }
  const [transactions, dgr, pettyCash] = await Promise.all([
    tx.transaction.count({
      // A family delete also cascades its members, so count rows linked to the
      // family directly OR only through a member (familyId null, personId set).
      where: byPerson ? { personId: scope.personId } : { OR: [{ familyId: scope.familyId }, { person: { familyId: scope.familyId } }] },
    }),
    tx.dgrReceipt.count({ where: receiptWhere }),
    tx.pettyCashReceipt.count({ where: receiptWhere }),
  ])
  return { transactions, receipts: dgr + pettyCash }
}
