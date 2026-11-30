-- Separate migration (own transaction) so the validation scan holds only a
-- SHARE UPDATE EXCLUSIVE lock. If this fails on a legacy row, fix that row's slug
-- (lowercase letters, digits, hyphens) and re-run `prisma migrate deploy`.
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_slug_format";
