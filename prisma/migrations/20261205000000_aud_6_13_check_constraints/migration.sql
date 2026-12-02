-- AUD-6-13: the database rejects impossible money / quantity / mark values, not only the app.
-- Prisma cannot model CHECK constraints, so they live only here (noted on each model in schema.prisma).
-- Each bound mirrors the app's own validation, so no write the app accepts today is refused:
--   RegistrationItem.quantity >= 1      eventRegistrationPricing skips quantity 0, never stores it
--   RegistrationItem.unitPrice >= 0     snapshot of TicketType.price (MONEY_DECIMAL_RE, unsigned)
--   ServiceHeadcount.adults/children >= 0   attendance.ts: z.number().int().min(0)
--   SundaySchoolExam.totalMarks > 0     ExamFormSchema: "Total marks must be more than 0"
--   SundaySchoolExamResult.score >= 0   parseScore: MONEY_DECIMAL_RE, 0 or more
--   FundraiserEntry.quantity >= 1       QUANTITY_RE /^(?!0+$)\d{1,4}$/
--   FundraiserEntry.unitPrice >= 0      MONEY_DECIMAL_RE (unsigned)
-- Not added: Transaction.amount is signed by design (invoice-unmark writes a negative reversal row);
-- score <= SundaySchoolExam.totalMarks spans two tables, which a CHECK cannot express.
--
-- NOT VALID: enforced for new and updated rows at once, without scanning existing rows here.
-- The next migration validates existing rows in its own transaction.
--
-- Rollback (Prisma has no down migrations):
--   ALTER TABLE "RegistrationItem" DROP CONSTRAINT "RegistrationItem_quantity_check", DROP CONSTRAINT "RegistrationItem_unitPrice_check";
--   ALTER TABLE "ServiceHeadcount" DROP CONSTRAINT "ServiceHeadcount_counts_check";
--   ALTER TABLE "SundaySchoolExam" DROP CONSTRAINT "SundaySchoolExam_totalMarks_check";
--   ALTER TABLE "SundaySchoolExamResult" DROP CONSTRAINT "SundaySchoolExamResult_score_check";
--   ALTER TABLE "FundraiserEntry" DROP CONSTRAINT "FundraiserEntry_quantity_check", DROP CONSTRAINT "FundraiserEntry_unitPrice_check";
--   DELETE FROM "_prisma_migrations" WHERE migration_name IN ('20261205000000_aud_6_13_check_constraints','20261205000100_aud_6_13_validate_checks');

ALTER TABLE "RegistrationItem"
  ADD CONSTRAINT "RegistrationItem_quantity_check" CHECK ("quantity" >= 1) NOT VALID,
  ADD CONSTRAINT "RegistrationItem_unitPrice_check" CHECK ("unitPrice" >= 0) NOT VALID;

ALTER TABLE "ServiceHeadcount"
  ADD CONSTRAINT "ServiceHeadcount_counts_check" CHECK ("adults" >= 0 AND "children" >= 0) NOT VALID;

ALTER TABLE "SundaySchoolExam"
  ADD CONSTRAINT "SundaySchoolExam_totalMarks_check" CHECK ("totalMarks" > 0) NOT VALID;

ALTER TABLE "SundaySchoolExamResult"
  ADD CONSTRAINT "SundaySchoolExamResult_score_check" CHECK ("score" >= 0) NOT VALID;

ALTER TABLE "FundraiserEntry"
  ADD CONSTRAINT "FundraiserEntry_quantity_check" CHECK ("quantity" >= 1) NOT VALID,
  ADD CONSTRAINT "FundraiserEntry_unitPrice_check" CHECK ("unitPrice" >= 0) NOT VALID;
