-- #1046: isReversalPairRow filters AuditLog.metadata->reversesTransactionId over every
-- TRANSACTION_CREATED row. Partial expression index so that lookup is an index probe.
-- Prisma sends the path as a bind parameter (ARRAY[$n]::text[]) with a redundant ::jsonb::jsonb
-- cast. The index is used only because the pg adapter uses unnamed statements, so each run is
-- planned with the real parameter values and the expression folds to a constant that matches
-- this index. A statementNameGenerator or a prepared-statement pooler would make plans generic
-- and skip the index.
-- Prisma cannot model an expression index, so this is raw SQL only; it is not represented in
-- schema.prisma (see the comment on AuditLog).
-- CONCURRENTLY (#1057): a plain build blocks audit inserts. Postgres rejects it inside a multi-statement
-- transaction, so this file must stay a SINGLE statement. Do not add statements here. If a build is
-- interrupted it can leave an INVALID index: run DROP INDEX CONCURRENTLY "AuditLog_reversesTransactionId_idx"
-- then run `prisma migrate resolve --rolled-back 20261202000000_auditlog_reverses_tx_index` and re-deploy.
CREATE INDEX CONCURRENTLY "AuditLog_reversesTransactionId_idx"
  ON "AuditLog" ((("metadata" #> ARRAY['reversesTransactionId']::text[])::jsonb))
  WHERE "action" = 'TRANSACTION_CREATED' AND "resourceType" = 'Transaction';
