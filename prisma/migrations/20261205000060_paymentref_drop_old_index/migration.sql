-- #1110: the unique index from 20261205000050 serves paymentRef lookups, so the plain index is redundant.
-- CONCURRENTLY: no lock against writes. Single statement per file (see 20261205000050).
DROP INDEX CONCURRENTLY IF EXISTS "Registration_paymentRef_idx";
