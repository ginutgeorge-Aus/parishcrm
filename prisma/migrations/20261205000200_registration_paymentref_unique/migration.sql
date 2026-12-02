-- AUD-6-11: one Stripe PaymentIntent backs at most one booking, enforced by the database.
-- The webhook refund/dispute path (cancelRegistrationByPaymentIntent) already assumes this:
-- it cancels whichever single row findFirst returns. NULL paymentRef (bank transfer, free
-- booking) is allowed on any number of rows: Postgres unique indexes treat NULLs as distinct.
-- A plain unique (not partial) index, so schema.prisma models it as @unique and the CI drift
-- check covers it. Expand-only: the non-unique Registration_paymentRef_idx (20261127000000) stays
-- for now and is dropped in a later release, so this migration passes the migration-safety gate.
--
-- Pre-check: abort with a clear message if duplicate refs already exist. A failed migration is
-- recorded as failed, so `migrate deploy` then refuses every later run (P3009) and the container
-- exits at start. To recover:
--   1. decide which registration keeps the ref and set paymentRef = NULL on the others
--      (record why in the audit log / ops issue; check Stripe for which booking was paid);
--   2. npx prisma migrate resolve --rolled-back 20261205000200_registration_paymentref_unique
--   3. re-run the deploy.
-- Find them manually with:
--   SELECT "paymentRef", array_agg(id ORDER BY id) FROM "Registration"
--   WHERE "paymentRef" IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--
-- Rollback (Prisma has no down migrations):
--   DROP INDEX "Registration_paymentRef_key";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261205000200_registration_paymentref_unique';
DO $$
DECLARE
  dupes text;
BEGIN
  SELECT string_agg(format('ids [%s]', ids), '; ') INTO dupes
  FROM (
    SELECT string_agg(id::text, ',' ORDER BY id) AS ids
    FROM "Registration" WHERE "paymentRef" IS NOT NULL
    GROUP BY "paymentRef" HAVING count(*) > 1
  ) d;
  IF dupes IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot add Registration_paymentRef_key: registrations share a paymentRef (%). Clear the ref on the extras, run `npx prisma migrate resolve --rolled-back 20261205000200_registration_paymentref_unique`, then redeploy.', dupes;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "Registration_paymentRef_key" ON "Registration"("paymentRef");
