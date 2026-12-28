-- Person.deceasedAt (#3475): pastoral "deceased" flag; birthday and anniversary emails skip the person / couple.
-- Nullable column with no default: a metadata-only change on PG 11+, no table rewrite. Additive and non-destructive. --
-- Rollback (in this order):
--   1. Revert the app change and drain/redeploy so no running build still reads or writes "deceasedAt".
--   2. ALTER TABLE "Person" DROP COLUMN "deceasedAt";
--   3. DELETE FROM "_prisma_migrations" WHERE migration_name = '20261226000000_person_deceased';
--      (otherwise a later deploy sees the migration as applied and never re-adds the column).
ALTER TABLE "Person" ADD COLUMN "deceasedAt" TIMESTAMP(3);
