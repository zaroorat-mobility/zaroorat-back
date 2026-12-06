-- Phase 3 (Outstation): Intercity rate plans, trip mode (ONE_WAY / ROUND_TRIP),
-- return date linkage, and plan relations on quotes, requests, and rides.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OutstationTripMode') THEN
    CREATE TYPE "OutstationTripMode" AS ENUM ('ONE_WAY', 'ROUND_TRIP');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "outstation_rate_plans" (
  "id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "origin_city_code" TEXT NOT NULL DEFAULT 'GLOBAL',
  "service_zone_id" UUID,
  "destination_city_name" TEXT,
  "vehicle_type_id" UUID NOT NULL,
  "currency" CHAR(3) NOT NULL DEFAULT 'INR',
  "display_order" SMALLINT NOT NULL DEFAULT 0,
  "one_way_enabled" BOOLEAN NOT NULL DEFAULT true,
  "round_trip_enabled" BOOLEAN NOT NULL DEFAULT true,
  "min_trip_distance_km" DECIMAL(8, 2) NOT NULL DEFAULT 30,
  "min_one_way_km" DECIMAL(8, 2) NOT NULL DEFAULT 100,
  "one_way_base_fare" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "one_way_per_km_rate" DECIMAL(10, 2) NOT NULL,
  "one_way_return_factor" DECIMAL(4, 2) NOT NULL DEFAULT 1.0,
  "one_way_driver_allowance" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "min_daily_km" DECIMAL(8, 2) NOT NULL DEFAULT 250,
  "round_trip_per_km_rate" DECIMAL(10, 2) NOT NULL,
  "driver_allowance_per_day" DECIMAL(10, 2) NOT NULL DEFAULT 300,
  "night_halt_allowance" DECIMAL(10, 2) NOT NULL DEFAULT 250,
  "free_waiting_min" SMALLINT NOT NULL DEFAULT 15,
  "waiting_per_min" DECIMAL(10, 2) NOT NULL DEFAULT 2,
  "booking_fee" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "platform_fee_pct" DECIMAL(5, 2) NOT NULL DEFAULT 0,
  "platform_fee_flat" DECIMAL(10, 2),
  "tax_rate_pct" DECIMAL(5, 2),
  "commission_rate_pct" DECIMAL(5, 2),
  "toll_included" BOOLEAN NOT NULL DEFAULT false,
  "state_permit_note" TEXT,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_by" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "outstation_rate_plans_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outstation_rate_plans_code_key" UNIQUE ("code"),
  CONSTRAINT "outstation_rate_plans_vehicle_type_id_fkey"
    FOREIGN KEY ("vehicle_type_id") REFERENCES "vehicle_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "outstation_rate_plans_service_zone_id_fkey"
    FOREIGN KEY ("service_zone_id") REFERENCES "service_zones"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "outstation_rate_plans_non_negative_check"
    CHECK (
      "min_trip_distance_km" > 0
      AND "min_one_way_km" >= 0
      AND "one_way_base_fare" >= 0
      AND "one_way_per_km_rate" >= 0
      AND "one_way_return_factor" >= 1
      AND "one_way_driver_allowance" >= 0
      AND "min_daily_km" > 0
      AND "round_trip_per_km_rate" >= 0
      AND "driver_allowance_per_day" >= 0
      AND "night_halt_allowance" >= 0
      AND "free_waiting_min" >= 0
      AND "waiting_per_min" >= 0
      AND "booking_fee" >= 0
      AND "platform_fee_pct" >= 0
      AND ("platform_fee_flat" IS NULL OR "platform_fee_flat" >= 0)
      AND ("tax_rate_pct" IS NULL OR ("tax_rate_pct" >= 0 AND "tax_rate_pct" <= 100))
      AND ("commission_rate_pct" IS NULL OR ("commission_rate_pct" >= 0 AND "commission_rate_pct" <= 100))
    )
);

CREATE INDEX IF NOT EXISTS "outstation_rate_plans_origin_active_order_idx"
  ON "outstation_rate_plans" ("origin_city_code", "is_active", "display_order");
CREATE INDEX IF NOT EXISTS "outstation_rate_plans_vehicle_origin_zone_active_idx"
  ON "outstation_rate_plans" ("vehicle_type_id", "origin_city_code", "service_zone_id", "is_active");

CREATE UNIQUE INDEX IF NOT EXISTS "outstation_rate_plans_active_default_zone_null_idx"
  ON "outstation_rate_plans" ("vehicle_type_id", "origin_city_code")
  WHERE "is_active" = true AND "destination_city_name" IS NULL AND "service_zone_id" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "outstation_rate_plans_active_default_zone_idx"
  ON "outstation_rate_plans" ("vehicle_type_id", "origin_city_code", "service_zone_id")
  WHERE "is_active" = true AND "destination_city_name" IS NULL AND "service_zone_id" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "outstation_rate_plans_active_corridor_idx"
  ON "outstation_rate_plans" ("vehicle_type_id", "origin_city_code", lower("destination_city_name"))
  WHERE "is_active" = true AND "destination_city_name" IS NOT NULL;

ALTER TABLE "ride_quotes"
  ADD COLUMN IF NOT EXISTS "trip_mode" "OutstationTripMode",
  ADD COLUMN IF NOT EXISTS "return_at" TIMESTAMP(3);

ALTER TABLE "ride_quote_options"
  ADD COLUMN IF NOT EXISTS "outstation_rate_plan_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ride_quote_options_outstation_rate_plan_id_fkey'
  ) THEN
    ALTER TABLE "ride_quote_options"
      ADD CONSTRAINT "ride_quote_options_outstation_rate_plan_id_fkey"
      FOREIGN KEY ("outstation_rate_plan_id") REFERENCES "outstation_rate_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "ride_requests"
  ADD COLUMN IF NOT EXISTS "outstation_rate_plan_id" UUID,
  ADD COLUMN IF NOT EXISTS "trip_mode" "OutstationTripMode",
  ADD COLUMN IF NOT EXISTS "return_at" TIMESTAMP(3);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ride_requests_outstation_rate_plan_id_fkey'
  ) THEN
    ALTER TABLE "ride_requests"
      ADD CONSTRAINT "ride_requests_outstation_rate_plan_id_fkey"
      FOREIGN KEY ("outstation_rate_plan_id") REFERENCES "outstation_rate_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "ride_requests_outstation_rate_plan_id_idx"
  ON "ride_requests" ("outstation_rate_plan_id");

ALTER TABLE "rides"
  ADD COLUMN IF NOT EXISTS "outstation_rate_plan_id" UUID,
  ADD COLUMN IF NOT EXISTS "trip_mode" "OutstationTripMode",
  ADD COLUMN IF NOT EXISTS "return_at" TIMESTAMP(3);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'rides_outstation_rate_plan_id_fkey'
  ) THEN
    ALTER TABLE "rides"
      ADD CONSTRAINT "rides_outstation_rate_plan_id_fkey"
      FOREIGN KEY ("outstation_rate_plan_id") REFERENCES "outstation_rate_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "rides_outstation_rate_plan_id_idx"
  ON "rides" ("outstation_rate_plan_id");
