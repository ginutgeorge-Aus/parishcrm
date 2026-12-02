-- AUD-6-11 (unique Registration.paymentRef) + AUD-6-13 (CHECK constraints), roll-up #3324.
--
-- Rollback (Prisma has no down migrations):
--   DROP INDEX "Registration_paymentRef_key";
--   CREATE INDEX "Registration_paymentRef_idx" ON "Registration"("paymentRef");
--   ALTER TABLE "Registration" DROP CONSTRAINT "Registration_totalAmount_check";
--   (same DROP CONSTRAINT for each *_check below)
--   DROP TRIGGER "SundaySchoolExamResult_score_max" ON "SundaySchoolExamResult";
--   DROP FUNCTION "ss_exam_result_score_max"();
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261205000000_paymentref_unique_and_checks';
--
-- Fail-safe: this runs in ONE transaction. If any existing row breaks a rule, the
-- whole migration rolls back and nothing changes. Run the read-only pre-check from the
-- PR description first, fix the rows it lists, then deploy. After a failed deploy, clear
-- Prisma's failed record: npx prisma migrate resolve --rolled-back 20261205000000_paymentref_unique_and_checks

DO $$
DECLARE dupes integer;
BEGIN
  SELECT count(*) INTO dupes FROM (
    SELECT "paymentRef" FROM "Registration" WHERE "paymentRef" IS NOT NULL
    GROUP BY "paymentRef" HAVING count(*) > 1
  ) d;
  IF dupes > 0 THEN
    RAISE EXCEPTION 'Registration.paymentRef has % duplicated value(s); resolve them first (see PR pre-check query)', dupes;
  END IF;
END $$;

-- One Stripe payment can be linked to at most one booking. NULLs stay distinct
-- (bank-transfer bookings have no paymentRef). The unique index also serves the
-- paymentRef lookups, so the plain index is dropped.
DROP INDEX "Registration_paymentRef_idx";
CREATE UNIQUE INDEX "Registration_paymentRef_key" ON "Registration"("paymentRef");

-- Mirror the app-side validation in the database (Prisma cannot model CHECKs).
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_price_check" CHECK ("price" >= 0);
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_capacity_check" CHECK ("capacity" IS NULL OR "capacity" > 0);
ALTER TABLE "Registration" ADD CONSTRAINT "Registration_totalAmount_check" CHECK ("totalAmount" >= 0);
ALTER TABLE "RegistrationItem" ADD CONSTRAINT "RegistrationItem_quantity_check" CHECK ("quantity" >= 1);
ALTER TABLE "RegistrationItem" ADD CONSTRAINT "RegistrationItem_unitPrice_check" CHECK ("unitPrice" >= 0);
ALTER TABLE "CheckoutSession" ADD CONSTRAINT "CheckoutSession_totalAmount_check" CHECK ("totalAmount" >= 0);
ALTER TABLE "CheckoutSession" ADD CONSTRAINT "CheckoutSession_surchargeCents_check" CHECK ("surchargeCents" >= 0);
ALTER TABLE "Fundraiser" ADD CONSTRAINT "Fundraiser_prices_check" CHECK ("unitPrice" >= 0 AND ("deliveryPrice" IS NULL OR "deliveryPrice" >= 0));
ALTER TABLE "FundraiserEntry" ADD CONSTRAINT "FundraiserEntry_quantity_check" CHECK ("quantity" >= 1);
ALTER TABLE "FundraiserEntry" ADD CONSTRAINT "FundraiserEntry_unitPrice_check" CHECK ("unitPrice" >= 0);
ALTER TABLE "FundraiserPayment" ADD CONSTRAINT "FundraiserPayment_amount_check" CHECK ("amount" > 0);
ALTER TABLE "SundaySchoolExam" ADD CONSTRAINT "SundaySchoolExam_totalMarks_check" CHECK ("totalMarks" > 0);
ALTER TABLE "SundaySchoolExamResult" ADD CONSTRAINT "SundaySchoolExamResult_score_check" CHECK ("score" >= 0);

-- A score may not exceed its exam's total. Cross-table, so a trigger, not a CHECK.
-- Lowering an exam's total below existing scores stays guarded by the app (it locks the
-- exam row and counts over-total scores first, src/lib/actions/sundaySchoolExam.ts).
CREATE FUNCTION "ss_exam_result_score_max"() RETURNS trigger AS $$
DECLARE total numeric;
BEGIN
  SELECT "totalMarks" INTO total FROM "SundaySchoolExam" WHERE "id" = NEW."examId";
  IF total IS NOT NULL AND NEW."score" > total THEN
    RAISE EXCEPTION 'score % exceeds exam total %', NEW."score", total USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "SundaySchoolExamResult_score_max"
  BEFORE INSERT OR UPDATE OF "score", "examId" ON "SundaySchoolExamResult"
  FOR EACH ROW EXECUTE FUNCTION "ss_exam_result_score_max"();
