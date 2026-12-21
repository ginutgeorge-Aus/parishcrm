-- Unique ownership nonce for a StripeEvent claim (issue #1233): two deliveries claiming in the same
-- millisecond no longer share a Date token. Nullable, no default: a metadata-only change, no table rewrite.
-- Existing rows stay NULL; they are completed or past their lease, so nothing needs to own them.
-- Rolling deploy: an older build keeps keying complete/release on "processedAt", which is still set, so it works on both row shapes.
-- Rollback (in this order):
--   1. Revert the app change and drain/redeploy so no running build still reads or writes "claimToken".
--   2. ALTER TABLE "StripeEvent" DROP COLUMN "claimToken";
--   3. DELETE FROM "_prisma_migrations" WHERE migration_name = '20261222000000_stripe_event_claim_token';
--      (otherwise a later deploy sees the migration as applied and never re-adds the column).
ALTER TABLE "StripeEvent" ADD COLUMN "claimToken" TEXT;
