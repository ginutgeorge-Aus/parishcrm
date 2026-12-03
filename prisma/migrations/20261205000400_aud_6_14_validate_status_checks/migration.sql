-- AUD-6-14: validate the CHECKs added NOT VALID by 20261205000300_aud_6_14_status_checks.
-- Separate migration (own transaction) so each scan holds only a SHARE UPDATE EXCLUSIVE lock.
-- If this fails, a legacy row has an unexpected status. The error names the constraint. Fix that row
-- (reviewed one-off UPDATE), then clear Prisma's failed-migration record:
--   npx prisma migrate resolve --rolled-back 20261205000400_aud_6_14_validate_status_checks
-- and only then re-run `prisma migrate deploy`. New writes stay checked in the meantime.
ALTER TABLE "DgrReceipt" VALIDATE CONSTRAINT "DgrReceipt_status_check";
ALTER TABLE "CelebrationSend" VALIDATE CONSTRAINT "CelebrationSend_status_check";
ALTER TABLE "GroupMessageRecipient" VALIDATE CONSTRAINT "GroupMessageRecipient_status_check";
ALTER TABLE "ReceiptSend" VALIDATE CONSTRAINT "ReceiptSend_status_check";
