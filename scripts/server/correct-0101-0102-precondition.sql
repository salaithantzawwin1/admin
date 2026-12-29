-- AMS car trip data correction: CAR-202612-0101 / CAR-202612-0102
-- Step 2/5: PRECONDITION (read-only; must PASS before apply)
-- Plan: docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8
--
-- Checks the exact Production pre-correction state. Any mismatch raises an
-- exception and psql exits non-zero. Run immediately before apply, and again
-- after rollback to prove the original state was restored.
--
-- Production run (after approval):
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 \
--     -f - < scripts/server/correct-0101-0102-precondition.sql

\set ON_ERROR_STOP on
\pset pager off

DO $$
BEGIN
  -- 0101 reference (must stay unchanged by the correction)
  IF NOT EXISTS (
    SELECT 1 FROM car_requests
    WHERE id = '1d460d2b-e591-41fa-a805-f1368514c8a8'
      AND "requestId" = '4dee25cd-38bf-41ba-80d0-174e27f21cc2'
      AND status = 'COMPLETED'
      AND "sharedTripId" = '8e11603c-1cd8-46d7-b67f-9e320b695100'
      AND "updatedAt" = TIMESTAMP '2026-12-29 10:06:56.887'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0101 request not COMPLETED as expected'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = 'a1a98040-c231-4ccf-a915-5747eff369a4'
      AND "carRequestId" = '1d460d2b-e591-41fa-a805-f1368514c8a8'
      AND "requestId" = '4dee25cd-38bf-41ba-80d0-174e27f21cc2'
      AND "vehicleId" = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
      AND "driverId" = '58fb88d0-82c2-49bd-858b-fe97c3fe0216'
      AND "activeLegId" = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'
      AND "departedAt" = TIMESTAMP '2026-12-29 06:43:07.599'
      AND "driverBackAtOfficeAt" = TIMESTAMP '2026-12-29 10:06:53.083'
      AND "releasedAt" = TIMESTAMP '2026-12-29 10:06:56.896'
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Precondition failed: 0101 assignment stamps/odometer not as expected'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'
      AND "assignmentId" = 'a1a98040-c231-4ccf-a915-5747eff369a4'
      AND status = 'COMPLETED'
      AND "departedAt" = TIMESTAMP '2026-12-29 06:43:07.599'
      AND "driverBackAtOfficeAt" = TIMESTAMP '2026-12-29 10:06:53.083'
      AND "releasedAt" = TIMESTAMP '2026-12-29 10:06:56.896'
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Precondition failed: 0101 leg not COMPLETED as expected'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_trips
    WHERE id = '2ba73b16-955a-40aa-b6fd-c3662f72a6af'
      AND "assignmentId" = 'a1a98040-c231-4ccf-a915-5747eff369a4'
      AND "legId" = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'
      AND status = 'COMPLETED'
      AND "startMileage" = 235888 AND "endMileage" = 235930
      AND "startedAt" = TIMESTAMP '2026-12-29 06:42:49.069'
      AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.534'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0101 trip not COMPLETED as expected'; END IF;

  -- 0102 target: request IN_PROGRESS, assignment open, leg/trip already COMPLETED
  IF NOT EXISTS (
    SELECT 1 FROM car_requests
    WHERE id = '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8'
      AND "requestId" = 'e8ee23fb-7559-4b9b-887f-d09e4293ca72'
      AND status = 'IN_PROGRESS'
      AND "sharedTripId" = '8e11603c-1cd8-46d7-b67f-9e320b695100'
      AND "updatedAt" = TIMESTAMP '2026-12-29 06:40:17.127'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0102 request not IN_PROGRESS as expected'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd'
      AND "carRequestId" = '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8'
      AND "requestId" = 'e8ee23fb-7559-4b9b-887f-d09e4293ca72'
      AND "vehicleId" = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
      AND "driverId" = '58fb88d0-82c2-49bd-858b-fe97c3fe0216'
      AND "activeLegId" = 'f664117d-7611-4764-814c-dfc63a656883'
      AND "releasedAt" IS NULL
      AND "departedAt" IS NULL
      AND "driverBackAtOfficeAt" IS NULL
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
      AND "estimatedReturnAt" = TIMESTAMP '2026-12-29 11:00:00'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0102 assignment not open with expected odometer/ETA'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = 'f664117d-7611-4764-814c-dfc63a656883'
      AND "assignmentId" = 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd'
      AND "carRequestId" = '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8'
      AND status = 'COMPLETED'
      AND "releasedAt" IS NULL
      AND "departedAt" IS NULL
      AND "driverBackAtOfficeAt" IS NULL
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
      AND "updatedAt" = TIMESTAMP '2026-12-29 10:06:52.599'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0102 leg not COMPLETED with missing depart/back stamps'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_trips
    WHERE id = '6d7c67aa-d9cd-4cf0-87a7-28948a752670'
      AND "assignmentId" = 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd'
      AND "legId" = 'f664117d-7611-4764-814c-dfc63a656883'
      AND status = 'COMPLETED'
      AND "startMileage" = 235888 AND "endMileage" = 235930
      AND "startedAt" = TIMESTAMP '2026-12-29 06:42:49.069'
      AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.587'
  ) THEN RAISE EXCEPTION 'Precondition failed: 0102 trip not COMPLETED as expected'; END IF;

  -- Driver and vehicle
  IF NOT EXISTS (
    SELECT 1 FROM drivers
    WHERE id = '58fb88d0-82c2-49bd-858b-fe97c3fe0216'
      AND status = 'ON_TRIP'
  ) THEN RAISE EXCEPTION 'Precondition failed: driver is not ON_TRIP'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM vehicles
    WHERE id = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
      AND "vehicleNo" = '4E2241'
      AND status = 'AVAILABLE'
      AND "currentMileage" = 235930
  ) THEN RAISE EXCEPTION 'Precondition failed: vehicle is not AVAILABLE at 235930 km'; END IF;

  -- No other open assignment for this vehicle/driver, and only 0102 is open in the group
  IF (SELECT count(*) FROM car_assignments
      WHERE "releasedAt" IS NULL
        AND id <> 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd'
        AND ("vehicleId" = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
             OR "driverId" = '58fb88d0-82c2-49bd-858b-fe97c3fe0216')) <> 0 THEN
    RAISE EXCEPTION 'Precondition failed: another open assignment exists for vehicle/driver';
  END IF;

  IF (SELECT count(*) FROM car_assignments a
      JOIN car_requests r ON r.id = a."carRequestId"
      WHERE r."sharedTripId" = '8e11603c-1cd8-46d7-b67f-9e320b695100'
        AND a."releasedAt" IS NULL) <> 1 THEN
    RAISE EXCEPTION 'Precondition failed: shared group open assignment count is not 1';
  END IF;

  -- No prior correction audit row
  IF (SELECT count(*) FROM audit_logs
      WHERE id = '01010102-0000-4000-8000-010101020102'
         OR (action = 'CAR_TRIP_DATA_CORRECTION'
             AND "recordId" = 'e8ee23fb-7559-4b9b-887f-d09e4293ca72')) <> 0 THEN
    RAISE EXCEPTION 'Precondition failed: correction audit row already exists';
  END IF;
END $$;

SELECT 'PRECONDITION' AS step, 'PASS' AS result;
