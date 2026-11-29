-- #857: per-claim fence for booking requests and a durable sent-but-unrecorded marker for invoice requests (both nullable, additive).
ALTER TABLE "VenueUsage" ADD COLUMN "bookingClaimId" TEXT;
ALTER TABLE "VenueUsageRequest" ADD COLUMN "sentUnrecordedAt" TIMESTAMP(3);
