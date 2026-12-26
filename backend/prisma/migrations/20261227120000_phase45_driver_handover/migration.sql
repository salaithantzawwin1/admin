-- Phase 4: driver handover — waiting status, handover odometer + leg links.
ALTER TYPE "TripStatus" ADD VALUE IF NOT EXISTS 'WAITING_HANDOVER';

ALTER TABLE "car_trip_legs"
  ADD COLUMN IF NOT EXISTS "handoverFromLegId" UUID,
  ADD COLUMN IF NOT EXISTS "handoverOdoKm" INTEGER,
  ADD COLUMN IF NOT EXISTS "handoverOdoPhoto" TEXT,
  ADD COLUMN IF NOT EXISTS "handoverOdoAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "takeoverAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "handoverConfirmedAt" TIMESTAMP(3);

DO $$ BEGIN
  ALTER TABLE "car_trip_legs" ADD CONSTRAINT "car_trip_legs_handoverFromLegId_fkey"
    FOREIGN KEY ("handoverFromLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "car_trip_legs_handoverFromLegId_idx" ON "car_trip_legs"("handoverFromLegId");

-- Leg status check predates WAITING_REPLACEMENT/WAITING_HANDOVER — widen it so
-- report-issue and handover can store their waiting leg status.
ALTER TABLE "car_trip_legs" DROP CONSTRAINT IF EXISTS "car_trip_legs_status_check";
ALTER TABLE "car_trip_legs" ADD CONSTRAINT "car_trip_legs_status_check" CHECK ("status" IN
  ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE','WAITING_REPLACEMENT','WAITING_HANDOVER','COMPLETED','RELEASED','CANCELLED'));
