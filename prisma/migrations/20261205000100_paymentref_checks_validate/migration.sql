-- Validates the NOT VALID CHECKs added by 20261205000000 (AUD-6-13, roll-up #3324).
-- Separate migration (own transaction) so each scan holds only a SHARE UPDATE EXCLUSIVE
-- lock and writes keep flowing. If this fails on a legacy row, the constraints from
-- 20261205000000 stay in place for new writes. Fix the row the PR pre-check lists, then:
--   npx prisma migrate resolve --rolled-back 20261205000100_paymentref_checks_validate
-- and only then re-run `prisma migrate deploy`.
ALTER TABLE "TicketType" VALIDATE CONSTRAINT "TicketType_price_check";
ALTER TABLE "TicketType" VALIDATE CONSTRAINT "TicketType_capacity_check";
ALTER TABLE "Registration" VALIDATE CONSTRAINT "Registration_totalAmount_check";
ALTER TABLE "RegistrationItem" VALIDATE CONSTRAINT "RegistrationItem_quantity_check";
ALTER TABLE "RegistrationItem" VALIDATE CONSTRAINT "RegistrationItem_unitPrice_check";
ALTER TABLE "CheckoutSession" VALIDATE CONSTRAINT "CheckoutSession_totalAmount_check";
ALTER TABLE "CheckoutSession" VALIDATE CONSTRAINT "CheckoutSession_surchargeCents_check";
ALTER TABLE "Fundraiser" VALIDATE CONSTRAINT "Fundraiser_prices_check";
ALTER TABLE "FundraiserEntry" VALIDATE CONSTRAINT "FundraiserEntry_quantity_check";
ALTER TABLE "FundraiserEntry" VALIDATE CONSTRAINT "FundraiserEntry_unitPrice_check";
ALTER TABLE "FundraiserPayment" VALIDATE CONSTRAINT "FundraiserPayment_amount_check";
ALTER TABLE "SundaySchoolExam" VALIDATE CONSTRAINT "SundaySchoolExam_totalMarks_check";
ALTER TABLE "SundaySchoolExamResult" VALIDATE CONSTRAINT "SundaySchoolExamResult_score_check";
