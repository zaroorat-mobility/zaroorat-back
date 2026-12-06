-- Phase 2 (Rentals): Hourly + Km packages, per-vehicle rental fare cards,
-- nullable drop coords on ride_quotes, and service_type + rental_package_id linkage.

CREATE TABLE IF NOT EXISTS "rental_packages" (
  "id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "city_code" TEXT NOT NULL DEFAULT 'GLOBAL',
  "duration_minutes" INTEGER NOT NULL,
  "included_km" DECIMAL(8, 2) NOT NULL,
  "display_order" SMALLINT NOT NULL DEFAULT 0,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_by" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "rental_packages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_packages_code_key" UNIQUE ("code"),
  CONSTRAINT "rental_packages_duration_minutes_check" CHECK ("duration_minutes" >= 15 AND "duration_minutes" <= 1440),
  CONSTRAINT "rental_packages_included_km_check" CHECK ("included_km" > 0)
);

CREATE INDEX IF NOT EXISTS "rental_packages_is_active_display_order_idx"
  ON "rental_packages" ("is_active", "display_order");
CREATE INDEX IF NOT EXISTS "rental_packages_city_code_is_active_idx"
  ON "rental_packages" ("city_code", "is_active");

CREATE TABLE IF NOT EXISTS "rental_package_fares" (
  "id" UUID NOT NULL,
  "package_id" UUID NOT NULL,
  "vehicle_type_id" UUID NOT NULL,
  "city_code" TEXT NOT NULL DEFAULT 'GLOBAL',
  "service_zone_id" UUID,
  "currency" CHAR(3) NOT NULL DEFAULT 'INR',
  "package_base_fare" DECIMAL(10, 2) NOT NULL,
  "extra_km_rate" DECIMAL(10, 2) NOT NULL,
  "extra_minute_rate" DECIMAL(10, 2) NOT NULL,
  "free_waiting_min" SMALLINT NOT NULL DEFAULT 5,
  "waiting_per_min" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "booking_fee" DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "platform_fee_pct" DECIMAL(5, 2) NOT NULL DEFAULT 0,
  "platform_fee_flat" DECIMAL(10, 2),
  "tax_rate_pct" DECIMAL(5, 2),
  "commission_rate_pct" DECIMAL(5, 2),
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_by" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "rental_package_fares_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_package_fares_package_id_fkey"
    FOREIGN KEY ("package_id") REFERENCES "rental_packages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "rental_package_fares_vehicle_type_id_fkey"
    FOREIGN KEY ("vehicle_type_id") REFERENCES "vehicle_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "rental_package_fares_service_zone_id_fkey"
    FOREIGN KEY ("service_zone_id") REFERENCES "service_zones"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "rental_package_fares_non_negative_check"
    CHECK (
      "package_base_fare" >= 0
      AND "extra_km_rate" >= 0
      AND "extra_minute_rate" >= 0
      AND "free_waiting_min" >= 0
      AND "waiting_per_min" >= 0
      AND "booking_fee" >= 0
      AND "platform_fee_pct" >= 0
      AND ("platform_fee_flat" IS NULL OR "platform_fee_flat" >= 0)
      AND ("tax_rate_pct" IS NULL OR ("tax_rate_pct" >= 0 AND "tax_rate_pct" <= 100))
      AND ("commission_rate_pct" IS NULL OR ("commission_rate_pct" >= 0 AND "commission_rate_pct" <= 100))
    )
);

CREATE INDEX IF NOT EXISTS "rental_package_fares_package_vehicle_city_zone_idx"
  ON "rental_package_fares" ("package_id", "vehicle_type_id", "city_code", "service_zone_id");
CREATE INDEX IF NOT EXISTS "rental_package_fares_vehicle_type_id_is_active_idx"
  ON "rental_package_fares" ("vehicle_type_id", "is_active");
CREATE UNIQUE INDEX IF NOT EXISTS "rental_package_fares_unique_global_zone_null_idx"
  ON "rental_package_fares" ("package_id", "vehicle_type_id", "city_code")
  WHERE "service_zone_id" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "rental_package_fares_unique_zone_idx"
  ON "rental_package_fares" ("package_id", "vehicle_type_id", "city_code", "service_zone_id")
  WHERE "service_zone_id" IS NOT NULL;

ALTER TABLE "ride_quotes"
  ALTER COLUMN "drop_lat" DROP NOT NULL,
  ALTER COLUMN "drop_lng" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "service_type" "RideServiceType" NOT NULL DEFAULT 'INSTANT',
  ADD COLUMN IF NOT EXISTS "rental_package_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ride_quotes_rental_package_id_fkey'
  ) THEN
    ALTER TABLE "ride_quotes"
      ADD CONSTRAINT "ride_quotes_rental_package_id_fkey"
      FOREIGN KEY ("rental_package_id") REFERENCES "rental_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "ride_quotes_rental_package_id_idx"
  ON "ride_quotes" ("rental_package_id");

ALTER TABLE "ride_requests"
  ADD COLUMN IF NOT EXISTS "service_type" "RideServiceType" NOT NULL DEFAULT 'INSTANT',
  ADD COLUMN IF NOT EXISTS "rental_package_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ride_requests_rental_package_id_fkey'
  ) THEN
    ALTER TABLE "ride_requests"
      ADD CONSTRAINT "ride_requests_rental_package_id_fkey"
      FOREIGN KEY ("rental_package_id") REFERENCES "rental_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "ride_requests_rental_package_id_idx"
  ON "ride_requests" ("rental_package_id");

ALTER TABLE "rides"
  ADD COLUMN IF NOT EXISTS "service_type" "RideServiceType" NOT NULL DEFAULT 'INSTANT',
  ADD COLUMN IF NOT EXISTS "rental_package_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'rides_rental_package_id_fkey'
  ) THEN
    ALTER TABLE "rides"
      ADD CONSTRAINT "rides_rental_package_id_fkey"
      FOREIGN KEY ("rental_package_id") REFERENCES "rental_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "rides_rental_package_id_idx"
  ON "rides" ("rental_package_id");
