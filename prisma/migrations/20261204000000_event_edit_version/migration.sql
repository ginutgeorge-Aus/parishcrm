-- Rollback (Prisma has no down migrations). NOT safe while the current build runs: the event
-- edit pages and actions read and write "editVersion". Deploy the previous build and drain all
-- current-build processes first, then drop the column (or simply keep it: the previous build
-- ignores it).
--   ALTER TABLE "Event" DROP COLUMN "editVersion";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261204000000_event_edit_version';

-- AUD-4-16: dedicated version for the event edit guard. Background writes (reminder sweep
-- claim/lease/mark, volunteer-link toggle, unpublish) bump "updatedAt" but not this
-- column, so an open edit form is no longer falsely reported stale. Metadata-only add
-- (constant default, PG 11+), backward compatible: old builds never touch it.
ALTER TABLE "Event" ADD COLUMN "editVersion" INTEGER NOT NULL DEFAULT 0;
