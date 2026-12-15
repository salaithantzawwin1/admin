-- Standalone vehicle fuel fills: a fill is recorded against the vehicle
-- directly (date + litres + price + odometer), with no trip required.
-- car_expenses.tripId becomes nullable (NULL = standalone fill), and the
-- odometer reading at the fill lets km / km-per-litre be derived between fills.
ALTER TABLE "car_expenses"
  ALTER COLUMN "tripId" DROP NOT NULL,
  ADD COLUMN "odometerKm" INTEGER;
