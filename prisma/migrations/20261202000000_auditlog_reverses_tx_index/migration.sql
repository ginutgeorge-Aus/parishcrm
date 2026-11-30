-- #1046: isReversalPairRow filters AuditLog.metadata->reversesTransactionId over every
-- TRANSACTION_CREATED row. Partial expression index so that lookup is an index probe.
-- The expression text matches what Prisma emits for a JSON path `equals` filter:
-- ("metadata" #> ARRAY['reversesTransactionId']::text[])::jsonb.
-- Prisma cannot model an expression index, so this is raw SQL only; it is not represented in
-- schema.prisma (see the comment on AuditLog).
CREATE INDEX "AuditLog_reversesTransactionId_idx"
  ON "AuditLog" ((("metadata" #> ARRAY['reversesTransactionId']::text[])::jsonb))
  WHERE "action" = 'TRANSACTION_CREATED' AND "resourceType" = 'Transaction';
