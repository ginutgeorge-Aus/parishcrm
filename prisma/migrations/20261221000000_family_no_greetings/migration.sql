-- Per-family "no greetings" switch: members of a flagged family get no birthday or anniversary email (issue #1253).
-- Constant default: a metadata-only change on PG 11+, no table rewrite. --
-- Rollback (in this order):
--   1. Revert the app change and drain/redeploy so no running build still reads or writes "noGreetings".
--   2. ALTER TABLE "Family" DROP COLUMN "noGreetings";
--   3. DELETE FROM "_prisma_migrations" WHERE migration_name = '20261221000000_family_no_greetings';
--      (otherwise a later deploy sees the migration as applied and never re-adds the column).
ALTER TABLE "Family" ADD COLUMN "noGreetings" BOOLEAN NOT NULL DEFAULT false;
