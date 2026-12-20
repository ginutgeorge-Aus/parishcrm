-- Per-family "no greetings" switch: members of a flagged family get no birthday or anniversary email (issue #1253).
-- Constant default: a metadata-only change on PG 11+, no table rewrite. Rollback: ALTER TABLE "Family" DROP COLUMN "noGreetings";
ALTER TABLE "Family" ADD COLUMN "noGreetings" BOOLEAN NOT NULL DEFAULT false;
