import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isReversalPairRow } from "@/lib/reversalPair"

/** Minimal db stub exposing only auditLog.findFirst. */
function dbReturning(row: { id: number } | null) {
  const findFirst = jest.fn().mockResolvedValue(row)
  return { db: { auditLog: { findFirst } } as never, findFirst }
}

describe("isReversalPairRow", () => {
  it("is true when an audit row matches either half of the pair", async () => {
    const { db } = dbReturning({ id: 1 })
    await expect(isReversalPairRow(db, 7)).resolves.toBe(true)
  })

  it("is false when no audit row matches", async () => {
    const { db } = dbReturning(null)
    await expect(isReversalPairRow(db, 7)).resolves.toBe(false)
  })

  it("filters by the reversesTransactionId JSON path over TRANSACTION_CREATED rows", async () => {
    const { db, findFirst } = dbReturning(null)
    await isReversalPairRow(db, 7)
    const where = findFirst.mock.calls[0][0].where
    expect(where.action).toBe("TRANSACTION_CREATED")
    expect(where.resourceType).toBe("Transaction")
    expect(where.OR).toContainEqual({ metadata: { path: ["reversesTransactionId"], equals: 7 } })
  })
})

describe("AuditLog reversesTransactionId index migration (#1046)", () => {
  it("creates the partial expression index matching Prisma's JSON-path SQL", () => {
    const sql = readFileSync(
      join(process.cwd(), "prisma/migrations/20261202000000_auditlog_reverses_tx_index/migration.sql"),
      "utf8",
    )
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY "AuditLog_reversesTransactionId_idx"`)
    expect(sql).toContain(`("metadata" #> ARRAY['reversesTransactionId']::text[])::jsonb`)
    expect(sql).toContain(`WHERE "action" = 'TRANSACTION_CREATED' AND "resourceType" = 'Transaction'`)
  })
})
