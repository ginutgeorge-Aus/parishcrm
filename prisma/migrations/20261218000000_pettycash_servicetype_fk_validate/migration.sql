-- AUD-6-05 follow-up (roll-up #3324): 20261127000000 re-added this FK as NOT VALID, so it was
-- enforced for new writes but never marked validated. Every existing row either has a NULL
-- serviceTypeId or pointed at a live ServiceType under the old ON DELETE SET NULL FK, so the scan
-- is expected to pass; prod is checked for orphaned serviceTypeId values before deploy.
-- If it fails on an orphaned row: fix that row, run
--   npx prisma migrate resolve --rolled-back 20261218000000_pettycash_servicetype_fk_validate
-- and only then re-run `prisma migrate deploy`. VALIDATE holds only SHARE UPDATE EXCLUSIVE (writes keep flowing).
-- Rollback: nothing to undo (validation only changes the constraint's convalidated flag).
ALTER TABLE "PettyCashReceipt" VALIDATE CONSTRAINT "PettyCashReceipt_serviceTypeId_fkey";
