-- Optional Trip Instructions Administration enters when assigning a car (and
-- can edit later from Car Request Details). Shown on the driver's Telegram
-- assignment card. Nullable, additive.
ALTER TABLE "car_assignments"
  ADD COLUMN "tripInstruction" TEXT;
