-- #1029: cap event-reminder retries per registration (additive, defaulted).
ALTER TABLE "Registration" ADD COLUMN "reminderFailures" INTEGER NOT NULL DEFAULT 0;
