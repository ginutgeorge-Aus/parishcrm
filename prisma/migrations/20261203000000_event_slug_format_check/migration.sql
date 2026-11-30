-- Rollback (Prisma has no down migrations):
--   ALTER TABLE "Event" DROP CONSTRAINT "Event_slug_format";
--   DELETE FROM "_prisma_migrations" WHERE migration_name IN ('20261203000000_event_slug_format_check','20261203000100_event_slug_format_validate');

-- Mirror the app slug rule (src/lib/actions/eventForm.ts: /^[a-z0-9-]+$/, max 200)
-- in the DB. NULL slugs (staff-only events) pass. NOT VALID: enforced for new
-- writes only, existing rows are not scanned here; the next migration validates.
ALTER TABLE "Event" ADD CONSTRAINT "Event_slug_format"
  CHECK ("slug" IS NULL OR ("slug" ~ '^[a-z0-9-]+$' AND char_length("slug") <= 200)) NOT VALID;
