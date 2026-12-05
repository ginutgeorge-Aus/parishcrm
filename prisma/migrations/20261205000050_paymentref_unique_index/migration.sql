-- AUD-6-11 / #1110: one Stripe payment links to at most one booking. NULLs stay distinct (bank-transfer
-- bookings have no paymentRef). CONCURRENTLY so registration writes are not blocked during the build.
-- Postgres rejects it inside a multi-statement transaction, so this file must stay a SINGLE statement.
-- The duplicate pre-check lives in 20261205000000. If a build is interrupted it can leave an INVALID
-- index: run DROP INDEX CONCURRENTLY "Registration_paymentRef_key", then
-- `prisma migrate resolve --rolled-back 20261205000050_paymentref_unique_index` and re-deploy.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Registration_paymentRef_key" ON "Registration"("paymentRef");
