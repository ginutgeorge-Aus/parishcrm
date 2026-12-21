-- #1287: explicit provenance for members archived with their family (was inferred from timestamp equality).
ALTER TABLE "Person" ADD COLUMN "archivedWithFamilyAt" TIMESTAMP(3);

-- Backfill: members of currently archived families whose archivedAt equals the family's
-- (the old inference), so unarchiveFamily keeps restoring exactly the same members.
UPDATE "Person" p
SET "archivedWithFamilyAt" = p."archivedAt"
FROM "Family" f
WHERE p."familyId" = f.id
  AND f."archivedAt" IS NOT NULL
  AND p."archivedAt" = f."archivedAt";
