-- AUD-6-14: free-text status columns -> Postgres enums (DgrReceipt + the send ledgers).
--
-- Converted in place (ALTER COLUMN ... TYPE ... USING), never DROP + ADD COLUMN: Prisma's
-- generated diff drops the column and loses every row's status, so this file is hand-written.
--
--   DgrReceipt.status              text -> "DgrReceiptStatus"  DRAFT|SENDING|SENT|FAILED|UNKNOWN (default DRAFT)
--   ReceiptSend.status             text -> "SendOutcome"       SUCCESS|FAILED
--   PaymentReminderSend.status     text -> "SendOutcome"       SUCCESS|FAILED
--   FundraiserReminderSend.status  text -> "SendOutcome"       PENDING|SUCCESS|FAILED
--   VenueUsageRequest.status       text -> "SendOutcome"       SUCCESS|FAILED or NULL
--   CelebrationSend.status         text -> "DeliveryStatus"    PENDING|SENT|FAILED|UNKNOWN (default PENDING)
--   GroupMessageRecipient.status   text -> "DeliveryStatus"    PENDING|SENT|FAILED|UNKNOWN (default PENDING)
--
-- Fail-safe: Prisma runs this file as one implicit transaction. The DO block below runs first
-- and RAISEs, listing every unexpected value per column, if any existing row holds a value
-- the enum does not have; nothing is changed then. Fix (or delete) the listed rows and deploy
-- again. After a failed deploy, clear Prisma's failed record first:
--   npx prisma migrate resolve --rolled-back 20261206000000_status_enums
--
-- Locking: each ALTER ... TYPE rewrites its table under an ACCESS EXCLUSIVE lock. These are
-- small ledger tables (one row per email sent), so the rewrite is brief.
--
-- Rollback (Prisma has no down migrations), per column, e.g.:
--   ALTER TABLE "DgrReceipt" ALTER COLUMN "status" DROP DEFAULT;
--   ALTER TABLE "DgrReceipt" ALTER COLUMN "status" TYPE TEXT USING "status"::text;
--   ALTER TABLE "DgrReceipt" ALTER COLUMN "status" SET DEFAULT 'DRAFT';
--   (same for each table above; CelebrationSend/GroupMessageRecipient default 'PENDING',
--    the others have no default), then:
--   DROP TYPE "DgrReceiptStatus"; DROP TYPE "SendOutcome"; DROP TYPE "DeliveryStatus";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261206000000_status_enums';

DO $$
DECLARE
  problems text := '';
  found text;
BEGIN
  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "DgrReceipt"
    WHERE "status" IS NULL OR "status" NOT IN ('DRAFT', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN');
  IF found IS NOT NULL THEN problems := problems || ' DgrReceipt.status: ' || found || ';'; END IF;

  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "ReceiptSend"
    WHERE "status" IS NULL OR "status" NOT IN ('PENDING', 'SUCCESS', 'FAILED');
  IF found IS NOT NULL THEN problems := problems || ' ReceiptSend.status: ' || found || ';'; END IF;

  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "PaymentReminderSend"
    WHERE "status" IS NULL OR "status" NOT IN ('PENDING', 'SUCCESS', 'FAILED');
  IF found IS NOT NULL THEN problems := problems || ' PaymentReminderSend.status: ' || found || ';'; END IF;

  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "FundraiserReminderSend"
    WHERE "status" IS NULL OR "status" NOT IN ('PENDING', 'SUCCESS', 'FAILED');
  IF found IS NOT NULL THEN problems := problems || ' FundraiserReminderSend.status: ' || found || ';'; END IF;

  -- Nullable: NULL is a valid value here (a month with no send attempt yet).
  SELECT string_agg(DISTINCT quote_literal("status"), ', ') INTO found FROM "VenueUsageRequest"
    WHERE "status" IS NOT NULL AND "status" NOT IN ('PENDING', 'SUCCESS', 'FAILED');
  IF found IS NOT NULL THEN problems := problems || ' VenueUsageRequest.status: ' || found || ';'; END IF;

  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "CelebrationSend"
    WHERE "status" IS NULL OR "status" NOT IN ('PENDING', 'SENT', 'FAILED', 'UNKNOWN');
  IF found IS NOT NULL THEN problems := problems || ' CelebrationSend.status: ' || found || ';'; END IF;

  SELECT string_agg(DISTINCT coalesce(quote_literal("status"), 'NULL'), ', ') INTO found FROM "GroupMessageRecipient"
    WHERE "status" IS NULL OR "status" NOT IN ('PENDING', 'SENT', 'FAILED', 'UNKNOWN');
  IF found IS NOT NULL THEN problems := problems || ' GroupMessageRecipient.status: ' || found || ';'; END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'AUD-6-14 status enum migration aborted, unexpected status values (nothing changed):%', problems
      USING HINT = 'Fix or delete those rows, run: npx prisma migrate resolve --rolled-back 20261206000000_status_enums, then deploy again.';
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "SendOutcome" AS ENUM ('PENDING', 'SUCCESS', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "DgrReceiptStatus" AS ENUM ('DRAFT', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN');

-- A text default cannot be cast to the enum automatically: drop it, convert, re-add it typed.
ALTER TABLE "DgrReceipt" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "DgrReceipt" ALTER COLUMN "status" TYPE "DgrReceiptStatus" USING "status"::"DgrReceiptStatus";
ALTER TABLE "DgrReceipt" ALTER COLUMN "status" SET DEFAULT 'DRAFT';

ALTER TABLE "ReceiptSend" ALTER COLUMN "status" TYPE "SendOutcome" USING "status"::"SendOutcome";

ALTER TABLE "PaymentReminderSend" ALTER COLUMN "status" TYPE "SendOutcome" USING "status"::"SendOutcome";

ALTER TABLE "FundraiserReminderSend" ALTER COLUMN "status" TYPE "SendOutcome" USING "status"::"SendOutcome";

ALTER TABLE "VenueUsageRequest" ALTER COLUMN "status" TYPE "SendOutcome" USING "status"::"SendOutcome";

ALTER TABLE "CelebrationSend" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "CelebrationSend" ALTER COLUMN "status" TYPE "DeliveryStatus" USING "status"::"DeliveryStatus";
ALTER TABLE "CelebrationSend" ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- Postgres rebuilds "GroupMessageRecipient_status_idx" on the new type as part of the ALTER.
ALTER TABLE "GroupMessageRecipient" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "GroupMessageRecipient" ALTER COLUMN "status" TYPE "DeliveryStatus" USING "status"::"DeliveryStatus";
ALTER TABLE "GroupMessageRecipient" ALTER COLUMN "status" SET DEFAULT 'PENDING';
