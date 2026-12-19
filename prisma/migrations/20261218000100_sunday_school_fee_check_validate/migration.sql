-- Validates the NOT VALID CHECK from 20261218000000 (own transaction, SHARE UPDATE EXCLUSIVE lock only).
-- If it fails on a legacy row, fix the row then: npx prisma migrate resolve --rolled-back 20261218000100_sunday_school_fee_check_validate
ALTER TABLE "SundaySchoolRegistration" VALIDATE CONSTRAINT "SundaySchoolRegistration_feeCents_check";
