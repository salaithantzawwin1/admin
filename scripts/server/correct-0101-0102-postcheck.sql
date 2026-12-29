-- AMS car trip data correction: CAR-202612-0101 / CAR-202612-0102
-- Step 4/5: POST-CHECK (read-only; run after apply)
-- Plan: docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8
--
-- Production run (after approval and apply):
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 \
--     -f - < scripts/server/correct-0101-0102-postcheck.sql
--
-- Raises on any mismatch. Run again after Production deploy/health checks.

\set ON_ERROR_STOP on
\pset pager off

DO $$
DECLARE
  c_req_0102 uuid := '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8';
  c_req_doc uuid := 'e8ee23fb-7559-4b9b-887f-d09e4293ca72';
  c_asg_0102 uuid := 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd';
  c_leg_0102 uuid := 'f664117d-7611-4764-814c-dfc63a656883';
  c_trip_0102 uuid := '6d7c67aa-d9cd-4cf0-87a7-28948a752670';
  c_driver uuid := '58fb88d0-82c2-49bd-858b-fe97c3fe0216';
  c_vehicle uuid := 'c35f693f-20be-47f0-b624-39e2c2cd456b';
  c_shared uuid := '8e11603c-1cd8-46d7-b67f-9e320b695100';
  c_audit_id uuid := '01010102-0000-4000-8000-010101020102';
  c_depart timestamp := TIMESTAMP '2026-12-29 06:43:07.599';
  c_back timestamp := TIMESTAMP '2026-12-29 10:06:53.083';
  c_release timestamp := TIMESTAMP '2026-12-29 10:06:56.896';
BEGIN
  -- 0101 unchanged
  IF NOT EXISTS (
    SELECT 1 FROM car_requests
    WHERE id = '1d460d2b-e591-41fa-a805-f1368514c8a8'
      AND status = 'COMPLETED' AND "sharedTripId" = c_shared
      AND "updatedAt" = TIMESTAMP '2026-12-29 10:06:56.887'
  ) THEN RAISE EXCEPTION 'Post-check failed: 0101 request changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = 'a1a98040-c231-4ccf-a915-5747eff369a4'
      AND "departedAt" = c_depart AND "driverBackAtOfficeAt" = c_back
      AND "releasedAt" = c_release
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: 0101 assignment changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'
      AND status = 'COMPLETED' AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
  ) THEN RAISE EXCEPTION 'Post-check failed: 0101 leg changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trips
    WHERE id = '2ba73b16-955a-40aa-b6fd-c3662f72a6af'
      AND status = 'COMPLETED' AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.534'
  ) THEN RAISE EXCEPTION 'Post-check failed: 0101 trip changed'; END IF;

  -- 0102 corrected
  IF NOT EXISTS (
    SELECT 1 FROM car_requests
    WHERE id = c_req_0102 AND "requestId" = c_req_doc
      AND status = 'COMPLETED' AND "sharedTripId" = c_shared
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 request is not COMPLETED'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = c_asg_0102
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
      AND "releasedAt" = c_release
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
      AND "vehicleId" = c_vehicle AND "driverId" = c_driver
      AND "estimatedReturnAt" = TIMESTAMP '2026-12-29 11:00:00'
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 assignment not corrected as expected'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = c_leg_0102
      AND status = 'COMPLETED'
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
      AND "releasedAt" IS NULL
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 leg status/stamps/odometer mismatch'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trips
    WHERE id = c_trip_0102
      AND status = 'COMPLETED'
      AND "startMileage" = 235888 AND "endMileage" = 235930
      AND "startedAt" = TIMESTAMP '2026-12-29 06:42:49.069'
      AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.587'
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 trip changed'; END IF;

  -- Driver, vehicle, open assignments
  IF NOT EXISTS (
    SELECT 1 FROM drivers WHERE id = c_driver AND status = 'AVAILABLE'
  ) THEN RAISE EXCEPTION 'Post-check failed: driver is not AVAILABLE'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vehicles
    WHERE id = c_vehicle AND "vehicleNo" = '4E2241'
      AND status = 'AVAILABLE' AND "currentMileage" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: vehicle is not AVAILABLE at 235930'; END IF;
  IF (SELECT count(*) FROM car_assignments a
      JOIN car_requests r ON r.id = a."carRequestId"
      WHERE r."sharedTripId" = c_shared AND a."releasedAt" IS NULL) <> 0 THEN
    RAISE EXCEPTION 'Post-check failed: shared group has an open assignment';
  END IF;
  IF (SELECT count(*) FROM car_assignments
      WHERE "releasedAt" IS NULL
        AND ("vehicleId" = c_vehicle OR "driverId" = c_driver)) <> 0 THEN
    RAISE EXCEPTION 'Post-check failed: vehicle/driver has an open assignment';
  END IF;

  -- Audit row exactly once
  IF (SELECT count(*) FROM audit_logs
      WHERE id = c_audit_id AND action = 'CAR_TRIP_DATA_CORRECTION'
        AND module = 'CARS' AND "recordId" = c_req_doc::text
        AND severity = 'WARNING' AND username = 'sysadmin'
        AND "oldValue" IS NOT NULL AND "newValue" IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'Post-check failed: correction audit row missing or wrong';
  END IF;

  -- No new notification for 0101/0102 since the correction audit row
  IF EXISTS (
    SELECT 1 FROM notifications n
    JOIN audit_logs a ON a.id = c_audit_id
    WHERE n."createdAt" >= a."createdAt"
      AND n."requestId" IN (
        '4dee25cd-38bf-41ba-80d0-174e27f21cc2',
        'e8ee23fb-7559-4b9b-887f-d09e4293ca72',
        'CAR-202612-0101',
        'CAR-202612-0102',
        '1d460d2b-e591-41fa-a805-f1368514c8a8',
        '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8'
      )
  ) THEN RAISE EXCEPTION 'Post-check failed: new notification exists for 0101/0102 after correction'; END IF;
END $$;

SELECT 'POST-CHECK' AS step, 'PASS' AS result;

\pset format aligned
SELECT r."requestId", d."docNumber", r.status::text AS request_status,
       a.id AS assignment_id, a."departedAt", a."driverBackAtOfficeAt", a."releasedAt",
       l.status AS leg_status, t.status::text AS trip_status,
       dr.status::text AS driver_status, v.status::text AS vehicle_status, v."currentMileage"
FROM car_requests r
JOIN request_documents d ON d.id = r."requestId"
JOIN car_assignments a ON a."carRequestId" = r.id
JOIN car_trip_legs l ON l."assignmentId" = a.id
JOIN car_trips t ON t."assignmentId" = a.id
CROSS JOIN drivers dr
CROSS JOIN vehicles v
WHERE r.id IN ('1d460d2b-e591-41fa-a805-f1368514c8a8', '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8')
  AND dr.id = '58fb88d0-82c2-49bd-858b-fe97c3fe0216'
  AND v.id = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
ORDER BY d."docNumber";
