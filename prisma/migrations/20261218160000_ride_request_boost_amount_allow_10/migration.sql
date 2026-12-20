-- Align ride_requests_boost_amount_check with RIDE_BOOST_AMOUNTS ([0, 10, 20, 30, 40, 50, 60]).
-- NOT VALID avoids failing on any historical -10 rows written before negative boost was removed,
-- while enforcing the current allowlist on all new inserts and updates.
ALTER TABLE "ride_requests"
  DROP CONSTRAINT IF EXISTS "ride_requests_boost_amount_check";

ALTER TABLE "ride_requests"
  ADD CONSTRAINT "ride_requests_boost_amount_check"
  CHECK ("boost_amount" IN (0, 10, 20, 30, 40, 50, 60)) NOT VALID;
