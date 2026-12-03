-- AUD-6-11 (unique Registration.paymentRef) + AUD-6-13 (CHECK constraints), roll-up #3324.
--
-- Rollback (Prisma has no down migrations):
--   DROP INDEX "Registration_paymentRef_key";
--   CREATE INDEX "Registration_paymentRef_idx" ON "Registration"("paymentRef");
--   ALTER TABLE "Registration" DROP CONSTRAINT "Registration_totalAmount_check";
--   (same DROP CONSTRAINT for each *_check below)
--   DROP TRIGGER "SundaySchoolExamResult_score_max" ON "SundaySchoolExamResult";
--   DROP FUNCTION "ss_exam_result_score_max"();
--   DELETE FROM "_prisma_migrations" WHERE migration_name IN ('20261205000000_paymentref_unique_and_checks','20261205000100_paymentref_checks_validate');
--
-- Fail-safe: Prisma sends this multi-statement file as one implicit transaction (the reason
-- CREATE INDEX CONCURRENTLY must sit alone in its own file, see 20261202000000). If any
-- statement fails, the whole file rolls back and nothing changes. Run the read-only pre-check
-- from the PR description first, fix the rows it lists, then deploy. After a failed deploy,
-- clear Prisma's failed record: npx prisma migrate resolve --rolled-back 20261205000000_paymentref_unique_and_checks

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
-- paymentRef lookups, so the plain index is dropped once the unique one exists.
CREATE UNIQUE INDEX "Registration_paymentRef_key" ON "Registration"("paymentRef");
DROP INDEX "Registration_paymentRef_idx";

-- Mirror the app-side validation in the database (Prisma cannot model CHECKs).
-- Numeric columns also reject 'NaN': Postgres sorts NaN above every number, so `>= 0`
-- alone would accept it. NOT VALID: enforced for new writes at once without scanning
-- existing rows here; 20261205000100 validates them under a weaker lock.
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_price_check" CHECK ("price" >= 0 AND "price" <> 'NaN') NOT VALID;
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_capacity_check" CHECK ("capacity" IS NULL OR "capacity" > 0) NOT VALID;
ALTER TABLE "Registration" ADD CONSTRAINT "Registration_totalAmount_check" CHECK ("totalAmount" >= 0 AND "totalAmount" <> 'NaN') NOT VALID;
ALTER TABLE "RegistrationItem" ADD CONSTRAINT "RegistrationItem_quantity_check" CHECK ("quantity" >= 1) NOT VALID;
ALTER TABLE "RegistrationItem" ADD CONSTRAINT "RegistrationItem_unitPrice_check" CHECK ("unitPrice" >= 0 AND "unitPrice" <> 'NaN') NOT VALID;
ALTER TABLE "CheckoutSession" ADD CONSTRAINT "CheckoutSession_totalAmount_check" CHECK ("totalAmount" >= 0 AND "totalAmount" <> 'NaN') NOT VALID;
ALTER TABLE "CheckoutSession" ADD CONSTRAINT "CheckoutSession_surchargeCents_check" CHECK ("surchargeCents" >= 0) NOT VALID;
ALTER TABLE "Fundraiser" ADD CONSTRAINT "Fundraiser_prices_check" CHECK ("unitPrice" >= 0 AND "unitPrice" <> 'NaN' AND ("deliveryPrice" IS NULL OR ("deliveryPrice" >= 0 AND "deliveryPrice" <> 'NaN'))) NOT VALID;
ALTER TABLE "FundraiserEntry" ADD CONSTRAINT "FundraiserEntry_quantity_check" CHECK ("quantity" >= 1) NOT VALID;
ALTER TABLE "FundraiserEntry" ADD CONSTRAINT "FundraiserEntry_unitPrice_check" CHECK ("unitPrice" >= 0 AND "unitPrice" <> 'NaN') NOT VALID;
ALTER TABLE "FundraiserPayment" ADD CONSTRAINT "FundraiserPayment_amount_check" CHECK ("amount" > 0 AND "amount" <> 'NaN') NOT VALID;
ALTER TABLE "SundaySchoolExam" ADD CONSTRAINT "SundaySchoolExam_totalMarks_check" CHECK ("totalMarks" > 0 AND "totalMarks" <> 'NaN') NOT VALID;
ALTER TABLE "SundaySchoolExamResult" ADD CONSTRAINT "SundaySchoolExamResult_score_check" CHECK ("score" >= 0 AND "score" <> 'NaN') NOT VALID;

-- A score may not exceed its exam's total. Cross-table, so a trigger, not a CHECK.
-- FOR SHARE: waits for a concurrent writer that has changed (or FOR UPDATE-locked) the exam
-- row, then reads its committed total, so a score cannot slip past a total being lowered.
-- Lowering an exam's total below existing scores stays guarded by the app (it locks the
-- exam row FOR UPDATE and counts over-total scores first, src/lib/actions/sundaySchoolExam.ts).
CREATE FUNCTION "ss_exam_result_score_max"() RETURNS trigger AS $$
DECLARE total numeric;
BEGIN
  SELECT "totalMarks" INTO total FROM "SundaySchoolExam" WHERE "id" = NEW."examId" FOR SHARE;
  IF total IS NOT NULL AND NEW."score" > total THEN
    RAISE EXCEPTION 'score % exceeds exam total %', NEW."score", total USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "SundaySchoolExamResult_score_max"
  BEFORE INSERT OR UPDATE OF "score", "examId" ON "SundaySchoolExamResult"
  FOR EACH ROW EXECUTE FUNCTION "ss_exam_result_score_max"();
