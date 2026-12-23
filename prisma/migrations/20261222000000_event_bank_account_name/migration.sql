-- Optional per-event bank account name shown with the BSB and account number.
ALTER TABLE "Event" ADD COLUMN "bankAccountName" TEXT;
