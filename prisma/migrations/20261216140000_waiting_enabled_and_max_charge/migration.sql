-- Add explicit waiting enable flag and optional per-ride max waiting charge cap
-- across all three tariff card models (daily/scheduled, rental packages, outstation).

ALTER TABLE "pricing_rules"
  ADD COLUMN IF NOT EXISTS "waiting_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "max_waiting_charge" DECIMAL(10, 2);

ALTER TABLE "pricing_rules"
  DROP CONSTRAINT IF EXISTS "pricing_rules_max_waiting_charge_check",
  ADD CONSTRAINT "pricing_rules_max_waiting_charge_check"
    CHECK ("max_waiting_charge" IS NULL OR "max_waiting_charge" >= 0);

ALTER TABLE "rental_package_fares"
  ADD COLUMN IF NOT EXISTS "waiting_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "max_waiting_charge" DECIMAL(10, 2);

ALTER TABLE "rental_package_fares"
  DROP CONSTRAINT IF EXISTS "rental_package_fares_max_waiting_charge_check",
  ADD CONSTRAINT "rental_package_fares_max_waiting_charge_check"
    CHECK ("max_waiting_charge" IS NULL OR "max_waiting_charge" >= 0);

ALTER TABLE "outstation_rate_plans"
  ADD COLUMN IF NOT EXISTS "waiting_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "max_waiting_charge" DECIMAL(10, 2);

ALTER TABLE "outstation_rate_plans"
  DROP CONSTRAINT IF EXISTS "outstation_rate_plans_max_waiting_charge_check",
  ADD CONSTRAINT "outstation_rate_plans_max_waiting_charge_check"
    CHECK ("max_waiting_charge" IS NULL OR "max_waiting_charge" >= 0);
