-- AUD-6-07: per-registration reminder marker (additive, nullable).
ALTER TABLE "Registration" ADD COLUMN "reminderSentAt" TIMESTAMP(3);
