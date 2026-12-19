-- Sunday School registration fee: DB-level floor to mirror the app (feeCents is the server-computed total in integer cents).
-- NOT VALID: enforced for new writes at once; existing rows are validated in the next migration under a weaker lock.
-- No new index here: the unique indexes on stripeSessionId and paymentRef were built in 20261217000000 on columns that
-- had just been added (all NULL, nothing to scan), so no CONCURRENTLY rebuild is needed. Applied migrations are not edited.
-- Rollback: ALTER TABLE "SundaySchoolRegistration" DROP CONSTRAINT "SundaySchoolRegistration_feeCents_check";
ALTER TABLE "SundaySchoolRegistration" ADD CONSTRAINT "SundaySchoolRegistration_feeCents_check" CHECK ("feeCents" IS NULL OR "feeCents" >= 0) NOT VALID;
