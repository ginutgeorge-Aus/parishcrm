-- DgrReceipt.lastAttemptAt (#1375): bulk send retries FAILED receipts oldest attempt first.
-- Nullable column with no default: a metadata-only change on PG 11+, no table rewrite. Additive and non-destructive.
-- Rollback (in this order):
--   1. Revert the app change and drain/redeploy so no running build still reads or writes "lastAttemptAt".
--   2. ALTER TABLE "DgrReceipt" DROP COLUMN "lastAttemptAt";
--   3. DELETE FROM "_prisma_migrations" WHERE migration_name = '20261229000000_dgr_receipt_last_attempt';
--      (otherwise a later deploy sees the migration as applied and never re-adds the column).
ALTER TABLE "DgrReceipt" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);
