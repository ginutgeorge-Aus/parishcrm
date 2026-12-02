-- AUD-6-13: validate the CHECKs added NOT VALID by 20261205000000_aud_6_13_check_constraints.
-- Separate migration (own transaction) so each scan holds only a SHARE UPDATE EXCLUSIVE lock;
-- reads and writes continue. If this fails, a legacy row breaks one rule. The error names the
-- constraint. Fix that row (the app's own edit screen, or a reviewed one-off UPDATE), then clear
-- Prisma's failed-migration record:
--   npx prisma migrate resolve --rolled-back 20261205000100_aud_6_13_validate_checks
-- and only then re-run `prisma migrate deploy`. New writes stay checked in the meantime.
ALTER TABLE "RegistrationItem" VALIDATE CONSTRAINT "RegistrationItem_quantity_check";
ALTER TABLE "RegistrationItem" VALIDATE CONSTRAINT "RegistrationItem_unitPrice_check";
ALTER TABLE "ServiceHeadcount" VALIDATE CONSTRAINT "ServiceHeadcount_counts_check";
ALTER TABLE "SundaySchoolExam" VALIDATE CONSTRAINT "SundaySchoolExam_totalMarks_check";
ALTER TABLE "SundaySchoolExamResult" VALIDATE CONSTRAINT "SundaySchoolExamResult_score_check";
ALTER TABLE "FundraiserEntry" VALIDATE CONSTRAINT "FundraiserEntry_quantity_check";
ALTER TABLE "FundraiserEntry" VALIDATE CONSTRAINT "FundraiserEntry_unitPrice_check";
