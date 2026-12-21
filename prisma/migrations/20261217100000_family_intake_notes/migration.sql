-- AlterTable
-- AUD-5-09: staff-only home for the membership intake block (previously appended to Family.notes, which VIEWER logins can read).
ALTER TABLE "Family" ADD COLUMN "intakeNotes" TEXT;
