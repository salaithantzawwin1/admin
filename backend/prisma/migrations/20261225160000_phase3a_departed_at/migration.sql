-- Plan §14 Phase 3A — additive nullable departedAt on assignment + leg.
-- Existing open trips that already recorded a departure reading are backfilled
-- as departed; new trips set it only when the driver taps Depart.

ALTER TABLE "car_assignments" ADD COLUMN IF NOT EXISTS "departedAt" TIMESTAMP(3);
ALTER TABLE "car_trip_legs" ADD COLUMN IF NOT EXISTS "departedAt" TIMESTAMP(3);

UPDATE "car_assignments"
SET "departedAt" = COALESCE("startOdoAt", "driverArrivedAt", CURRENT_TIMESTAMP)
WHERE "departedAt" IS NULL
  AND "startOdoKm" IS NOT NULL
  AND "driverBackAtOfficeAt" IS NULL;

UPDATE "car_trip_legs"
SET "departedAt" = COALESCE("startOdoAt", "driverArrivedAt", CURRENT_TIMESTAMP)
WHERE "departedAt" IS NULL
  AND "startOdoKm" IS NOT NULL
  AND "driverBackAtOfficeAt" IS NULL;
