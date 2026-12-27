-- Plan Phase 7 (Q4/Q8/Q14) — separate odometer status from leg lifecycle status.
-- Additive and idempotent: new column with a default; existing rows are mapped
-- once from their lifecycle status and readings.
ALTER TABLE "car_trip_legs" ADD COLUMN IF NOT EXISTS "odoStatus" TEXT NOT NULL DEFAULT 'ACTIVE';

DO $$ BEGIN
  ALTER TABLE "car_trip_legs" ADD CONSTRAINT "car_trip_legs_odoStatus_check"
    CHECK ("odoStatus" IN ('ACTIVE', 'SUPERSEDED', 'RELEASED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

UPDATE "car_trip_legs"
SET "odoStatus" = CASE
  -- released/cancelled before the car left the office: the odometer is not part
  -- of any trip distance. A start reading that was already keyed (old car before
  -- a vehicle change) is SUPERSEDED; with no reading it is RELEASED.
  WHEN "status" IN ('RELEASED', 'CANCELLED')
    AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL AND "endOdoKm" IS NULL
    AND "startOdoKm" IS NOT NULL THEN 'SUPERSEDED'
  WHEN "status" IN ('RELEASED', 'CANCELLED')
    AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL AND "endOdoKm" IS NULL THEN 'RELEASED'
  -- every other leg either ran or is still active: its readings count.
  ELSE 'ACTIVE'
END;
