-- Separate migration (own transaction) so the validation scan holds only a
-- SHARE UPDATE EXCLUSIVE lock. If this fails on a legacy row, fix that row's slug
-- (lowercase letters, digits, hyphens), then clear Prisma's failed-migration record:
--   npx prisma migrate resolve --rolled-back 20261203000100_event_slug_format_validate
-- and only then re-run `prisma migrate deploy`.
ALTER TABLE "Event" VALIDATE CONSTRAINT "Event_slug_format";
