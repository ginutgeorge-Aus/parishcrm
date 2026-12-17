-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "recipientAbn" TEXT;

-- Backfill: invoices rendered the linked customer's live ABN until now, so copy it once to
-- freeze what they already show. Later customer edits no longer change any invoice.
UPDATE "Invoice" SET "recipientAbn" = c."abn"
FROM "Customer" c
WHERE "Invoice"."customerId" = c."id" AND c."abn" IS NOT NULL;
