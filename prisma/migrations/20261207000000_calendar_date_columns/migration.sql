-- AUD-6-21: calendar-date columns TIMESTAMP(3) -> DATE.
--
-- These columns hold a calendar day, not an instant. As timestamps they were correct only while
-- every writer stored UTC midnight (the app convention); a DATE column cannot drift.
--
--   Transaction.date
--   PettyCashReceipt.date, PettyCashExpense.date, PettyCashTransfer.date
--   AccountOpeningBalance.asOfDate
--   ReconciliationStatement.statementDate
--   Invoice.issueDate, Invoice.dueDate
--
-- Converted in place (ALTER COLUMN ... TYPE DATE USING col::date), so no row is lost. Postgres
-- rebuilds every index on these columns (incl. the ReconciliationStatement
-- (paymentAccountId, statementDate) unique key) as part of the ALTER.
--
-- Fail-safe: Prisma runs this file as one implicit transaction. The DO block below runs first and
-- RAISEs, with a per-column count, if any existing value is not exactly at UTC midnight: the cast
-- would silently drop its time part, which for a Sydney-local midnight stored as 13:00/14:00 UTC
-- the day before means the wrong calendar day. Nothing is changed then. Inspect and fix the
-- listed rows by hand, then clear Prisma's failed record and deploy again:
--   npx prisma migrate resolve --rolled-back 20261207000000_calendar_date_columns
--
-- Locking: each ALTER ... TYPE rewrites its table under an ACCESS EXCLUSIVE lock. Transaction is
-- the largest table (a few rows per week per church), so the rewrite is brief.
--
-- Rollback (Prisma has no down migrations; lossless, every value is a UTC midnight), per column:
--   ALTER TABLE "Transaction" ALTER COLUMN "date" TYPE TIMESTAMP(3) USING "date"::timestamp(3);
--   (same for each column above), then:
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261207000000_calendar_date_columns';

DO $$
DECLARE
  problems text := '';
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM "Transaction" WHERE "date" <> date_trunc('day', "date");
  IF n > 0 THEN problems := problems || ' Transaction.date: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "PettyCashReceipt" WHERE "date" <> date_trunc('day', "date");
  IF n > 0 THEN problems := problems || ' PettyCashReceipt.date: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "PettyCashExpense" WHERE "date" <> date_trunc('day', "date");
  IF n > 0 THEN problems := problems || ' PettyCashExpense.date: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "PettyCashTransfer" WHERE "date" <> date_trunc('day', "date");
  IF n > 0 THEN problems := problems || ' PettyCashTransfer.date: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "AccountOpeningBalance" WHERE "asOfDate" <> date_trunc('day', "asOfDate");
  IF n > 0 THEN problems := problems || ' AccountOpeningBalance.asOfDate: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "ReconciliationStatement" WHERE "statementDate" <> date_trunc('day', "statementDate");
  IF n > 0 THEN problems := problems || ' ReconciliationStatement.statementDate: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "Invoice" WHERE "issueDate" <> date_trunc('day', "issueDate");
  IF n > 0 THEN problems := problems || ' Invoice.issueDate: ' || n || ';'; END IF;

  SELECT count(*) INTO n FROM "Invoice" WHERE "dueDate" <> date_trunc('day', "dueDate");
  IF n > 0 THEN problems := problems || ' Invoice.dueDate: ' || n || ';'; END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'AUD-6-21 calendar date migration aborted, rows not at UTC midnight (nothing changed):%', problems
      USING HINT = 'Fix those rows to the intended calendar day at 00:00 UTC, run: npx prisma migrate resolve --rolled-back 20261207000000_calendar_date_columns, then deploy again.';
  END IF;
END $$;

ALTER TABLE "Transaction" ALTER COLUMN "date" TYPE DATE USING "date"::date;

ALTER TABLE "PettyCashReceipt" ALTER COLUMN "date" TYPE DATE USING "date"::date;

ALTER TABLE "PettyCashExpense" ALTER COLUMN "date" TYPE DATE USING "date"::date;

ALTER TABLE "PettyCashTransfer" ALTER COLUMN "date" TYPE DATE USING "date"::date;

ALTER TABLE "AccountOpeningBalance" ALTER COLUMN "asOfDate" TYPE DATE USING "asOfDate"::date;

ALTER TABLE "ReconciliationStatement" ALTER COLUMN "statementDate" TYPE DATE USING "statementDate"::date;

ALTER TABLE "Invoice" ALTER COLUMN "issueDate" TYPE DATE USING "issueDate"::date;

ALTER TABLE "Invoice" ALTER COLUMN "dueDate" TYPE DATE USING "dueDate"::date;
