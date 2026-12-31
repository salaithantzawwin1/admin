-- §13 ferry timeout auto-release/cancel with missing end odometer.
-- Additive forward-only column.
ALTER TABLE "ferry_trips"
  ADD COLUMN IF NOT EXISTS "autoReleasedAt" TIMESTAMP(3);
