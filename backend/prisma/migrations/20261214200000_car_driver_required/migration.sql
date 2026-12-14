-- Self-drive car requests: the requester may ask for a car with no company
-- driver. Existing rows default to true (driver needed) — nothing changes for
-- them; Administration can set the flag later from the Car panel (admin-edit).
ALTER TABLE "car_requests"
  ADD COLUMN IF NOT EXISTS "driverRequired" BOOLEAN NOT NULL DEFAULT true;
