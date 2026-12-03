-- AUD-6-14: the database rejects a mistyped status, not only the app. A typo'd status row would
-- silently drop out of every status filter. CHECK (not a Postgres enum): additive, no table rewrite,
-- and adding a status later is a one-line constraint swap. Prisma cannot model CHECKs, so they live
-- only here (noted on each model in schema.prisma). Value sets mirror what the app writes today:
--   DgrReceipt.status             DGR_STATUS in src/lib/dgr.ts (DRAFT, SENDING, SENT, FAILED, UNKNOWN)
--   CelebrationSend.status        celebrationClaim.ts (PENDING, SENT, FAILED, UNKNOWN)
--   GroupMessageRecipient.status  groupMessageDeliver.ts (PENDING, SENT, FAILED, UNKNOWN)
--   ReceiptSend.status            receipt.ts (SUCCESS, FAILED)
-- Not added: PaymentReminderSend, FundraiserReminderSend (fundraiser claim row also writes PENDING;
-- follow-up), VenueUsageRequest.status (nullable, set through a separate list), Person.maritalStatus.
--
-- NOT VALID: enforced for new and updated rows at once, without scanning existing rows here.
-- The next migration validates existing rows in its own transaction.
--
-- Rollback (Prisma has no down migrations):
--   ALTER TABLE "DgrReceipt" DROP CONSTRAINT "DgrReceipt_status_check";
--   ALTER TABLE "CelebrationSend" DROP CONSTRAINT "CelebrationSend_status_check";
--   ALTER TABLE "GroupMessageRecipient" DROP CONSTRAINT "GroupMessageRecipient_status_check";
--   ALTER TABLE "ReceiptSend" DROP CONSTRAINT "ReceiptSend_status_check";
--   DELETE FROM "_prisma_migrations" WHERE migration_name IN ('20261205000300_aud_6_14_status_checks','20261205000400_aud_6_14_validate_status_checks');

ALTER TABLE "DgrReceipt"
  ADD CONSTRAINT "DgrReceipt_status_check" CHECK ("status" IN ('DRAFT','SENDING','SENT','FAILED','UNKNOWN')) NOT VALID;

ALTER TABLE "CelebrationSend"
  ADD CONSTRAINT "CelebrationSend_status_check" CHECK ("status" IN ('PENDING','SENT','FAILED','UNKNOWN')) NOT VALID;

ALTER TABLE "GroupMessageRecipient"
  ADD CONSTRAINT "GroupMessageRecipient_status_check" CHECK ("status" IN ('PENDING','SENT','FAILED','UNKNOWN')) NOT VALID;

ALTER TABLE "ReceiptSend"
  ADD CONSTRAINT "ReceiptSend_status_check" CHECK ("status" IN ('SUCCESS','FAILED')) NOT VALID;
