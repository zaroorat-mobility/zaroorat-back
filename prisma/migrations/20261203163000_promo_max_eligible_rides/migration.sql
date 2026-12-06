-- PROMO-02: Replace First Ride Only binary toggle with configurable max_eligible_rides limit
ALTER TABLE "promotions"
  ADD COLUMN IF NOT EXISTS "max_eligible_rides" INTEGER;

ALTER TABLE "promotions"
  DROP CONSTRAINT IF EXISTS "promotions_max_eligible_rides_check";
ALTER TABLE "promotions"
  ADD CONSTRAINT "promotions_max_eligible_rides_check"
  CHECK ("max_eligible_rides" IS NULL OR "max_eligible_rides" >= 1);

-- Backfill existing first_ride_only promotions so historical rules remain enforced (first 1 ride)
UPDATE "promotions"
SET "max_eligible_rides" = 1
WHERE "first_ride_only" = true
  AND "max_eligible_rides" IS NULL;
