-- AUD-4-28: claim lease for venue booking requests (nullable, additive). Existing rows stay NULL = confirmed asked.
ALTER TABLE "VenueUsage" ADD COLUMN IF NOT EXISTS "bookingClaimedAt" TIMESTAMP(3);
