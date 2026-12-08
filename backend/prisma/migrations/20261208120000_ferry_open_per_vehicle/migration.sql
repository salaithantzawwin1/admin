-- Audit P1-3: one OPEN ferry trip per CAR, not just per driver.
--
-- `startForDriver()` reads four tables and then creates the row; two drivers
-- picking the same car at the same moment both passed. The driver side already
-- has `ferry_one_open_per_driver` (20261201120000_ferry_trips); Prisma cannot
-- express a partial index, so the twin is hand-written here, exactly like it.
-- No status-conditional `updateMany` can stand in for it: a car reserved for a
-- later car trip is IN_USE, which the widened eligibility rule (P1-2) now lets
-- a ferry trip start from.
CREATE UNIQUE INDEX "ferry_one_open_per_vehicle" ON "ferry_trips"("vehicleId") WHERE "status" = 'OPEN';
