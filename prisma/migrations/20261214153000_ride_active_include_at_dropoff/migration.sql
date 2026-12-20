-- Extend active-ride partial unique indexes to include DRIVER_AT_DROPOFF so
-- a driver or customer cannot accept or create a second active ride while
-- awaiting trip completion at the drop-off point.

DROP INDEX IF EXISTS "rides_active_driver_key";
CREATE UNIQUE INDEX "rides_active_driver_key"
  ON "rides" ("driver_id")
  WHERE "status" IN ('ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'DRIVER_AT_DROPOFF');

DROP INDEX IF EXISTS "rides_active_customer_key";
CREATE UNIQUE INDEX "rides_active_customer_key"
  ON "rides" ("customer_id")
  WHERE "status" IN ('ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'DRIVER_AT_DROPOFF');
