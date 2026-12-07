-- #3312: single-use public registration form nonce (additive new table).
CREATE TABLE "FormNonce" (
    "nonce" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FormNonce_pkey" PRIMARY KEY ("nonce")
);

CREATE INDEX "FormNonce_expiresAt_idx" ON "FormNonce"("expiresAt");
