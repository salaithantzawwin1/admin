-- Plan §23 Phase A (post-departure vehicle+driver swap):
--   * old leg status RETURNING (car + driver on the way back to the office)
--   * new leg link changeFromLegId -> old leg
-- The partial unique index car_trip_legs_one_active_per_request is NOT changed:
-- RETURNING is excluded from its active-status list, so a request can hold one
-- active leg (new car/driver) and one open RETURNING leg (old car/driver).

ALTER TABLE "car_trip_legs"
  ADD COLUMN IF NOT EXISTS "changeFromLegId" UUID;

DO $$ BEGIN
  ALTER TABLE "car_trip_legs" ADD CONSTRAINT "car_trip_legs_changeFromLegId_fkey"
    FOREIGN KEY ("changeFromLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "car_trip_legs_changeFromLegId_idx" ON "car_trip_legs"("changeFromLegId");

-- Widen the leg status check so the old leg of a swap can wait for Back at Office.
ALTER TABLE "car_trip_legs" DROP CONSTRAINT IF EXISTS "car_trip_legs_status_check";
ALTER TABLE "car_trip_legs" ADD CONSTRAINT "car_trip_legs_status_check" CHECK ("status" IN
  ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE','WAITING_REPLACEMENT','WAITING_HANDOVER','RETURNING','COMPLETED','RELEASED','CANCELLED'));
