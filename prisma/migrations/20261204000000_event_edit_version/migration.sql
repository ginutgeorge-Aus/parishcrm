-- Rollback (Prisma has no down migrations). NOT safe while this build runs: the organiser
-- edit page selects "editVersion" and the edit/publish actions read and write it, so
-- dropping it makes them fail. First deploy the previous build and drain every process
-- of this build, then (the previous build ignores the column) run:
--   ALTER TABLE "Event" DROP COLUMN "editVersion";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261204000000_event_edit_version';

-- AUD-4-16: dedicated version for the event edit guard. Background writes (reminder sweep
-- claim/lease/mark, volunteer-link and publish toggles) bump "updatedAt" but not this
-- column, so an open edit form is no longer falsely reported stale. Metadata-only add
-- (constant default, PG 11+), backward compatible: old builds never touch it.
ALTER TABLE "Event" ADD COLUMN "editVersion" INTEGER NOT NULL DEFAULT 0;
