-- #68 (audit StMarkCRM#3320): processed Stripe webhook event ids (additive new table, no data touched).
-- Rollback: DROP TABLE "StripeEvent"; the webhook then simply stops de-duplicating (handlers stay idempotent).
CREATE TABLE "StripeEvent" (
    "id" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "StripeEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StripeEvent_processedAt_idx" ON "StripeEvent"("processedAt");
