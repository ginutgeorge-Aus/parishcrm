-- AUD-6-05 follow-up (roll-up #3324): 20261127000000 re-added this FK as NOT VALID, so it was
-- enforced for new writes but never marked validated. Every existing row either has a NULL
-- serviceTypeId or pointed at a live ServiceType under the old ON DELETE SET NULL FK, so the scan
-- is expected to pass. Check prod for orphans before deploy: a failed VALIDATE aborts the migration. VALIDATE holds only SHARE UPDATE EXCLUSIVE (writes keep flowing).
-- Rollback: nothing to undo (validation only changes the constraint's convalidated flag).
ALTER TABLE "PettyCashReceipt" VALIDATE CONSTRAINT "PettyCashReceipt_serviceTypeId_fkey";
