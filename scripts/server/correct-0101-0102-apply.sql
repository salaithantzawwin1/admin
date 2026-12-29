-- AMS car trip data correction: CAR-202612-0101 / CAR-202612-0102
-- Step 3/5: APPLY (single transaction; backup + precondition required)
-- Plan: docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8
--
-- PRODUCTION USE REQUIRES EXPLICIT USER/BUSINESS APPROVAL.
-- Run step 1 backup and step 2 precondition first.
-- Production run (after approval):
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 \
--     -f - < scripts/server/correct-0101-0102-apply.sql
--
-- Locks the affected rows, re-checks the exact pre-state, checks the backup
-- schema, performs the guarded updates, writes ONE audit row, runs in-
-- transaction post-checks, and COMMITs only when every row count is 1.
-- If the approving admin is not sysadmin, edit c_operator below before running.

\set ON_ERROR_STOP on
\pset pager off

BEGIN;

DO $do$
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
  c_operator text := 'sysadmin';
  c_depart timestamp := TIMESTAMP '2026-12-29 06:43:07.599';
  c_back timestamp := TIMESTAMP '2026-12-29 10:06:53.083';
  c_release timestamp := TIMESTAMP '2026-12-29 10:06:56.896';
  v_req car_requests%ROWTYPE;
  v_asg car_assignments%ROWTYPE;
  v_leg car_trip_legs%ROWTYPE;
  v_trip car_trips%ROWTYPE;
  v_drv drivers%ROWTYPE;
  v_veh vehicles%ROWTYPE;
  v_ref_req car_requests%ROWTYPE;
  v_ref_asg car_assignments%ROWTYPE;
  v_ref_leg car_trip_legs%ROWTYPE;
  v_ref_trip car_trips%ROWTYPE;
  v_old jsonb;
  v_new jsonb;
  n int;
BEGIN
  -- 0. Backup must exist and contain the expected pre-correction rows.
  IF to_regclass('car_correction_0102_backup.backup_info') IS NULL
     OR to_regclass('car_correction_0102_backup.car_requests_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_assignments_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_trip_legs_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_trips_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.drivers_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.vehicles_bak') IS NULL THEN
    RAISE EXCEPTION 'Apply aborted: backup schema/tables missing (run correct-0101-0102-backup.sql first)';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.car_requests_bak
      WHERE id = c_req_0102 AND status = 'IN_PROGRESS'
        AND "updatedAt" = TIMESTAMP '2026-12-29 06:40:17.127') <> 1 THEN
    RAISE EXCEPTION 'Apply aborted: backup 0102 request does not match expected pre-state';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.car_assignments_bak
      WHERE id = c_asg_0102 AND "releasedAt" IS NULL
        AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL) <> 1 THEN
    RAISE EXCEPTION 'Apply aborted: backup 0102 assignment does not match expected pre-state';
  END IF;

  -- 1. Lock and load affected rows (lock target first, then references).
  SELECT * INTO v_req FROM car_requests WHERE id = c_req_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0102 car_request not found'; END IF;
  SELECT * INTO v_asg FROM car_assignments WHERE id = c_asg_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0102 assignment not found'; END IF;
  SELECT * INTO v_leg FROM car_trip_legs WHERE id = c_leg_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0102 leg not found'; END IF;
  SELECT * INTO v_trip FROM car_trips WHERE id = c_trip_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0102 trip not found'; END IF;
  SELECT * INTO v_drv FROM drivers WHERE id = c_driver FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: driver not found'; END IF;
  SELECT * INTO v_veh FROM vehicles WHERE id = c_vehicle FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: vehicle not found'; END IF;

  SELECT * INTO v_ref_req FROM car_requests
   WHERE id = '1d460d2b-e591-41fa-a805-f1368514c8a8' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0101 car_request not found'; END IF;
  SELECT * INTO v_ref_asg FROM car_assignments
   WHERE id = 'a1a98040-c231-4ccf-a915-5747eff369a4' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0101 assignment not found'; END IF;
  SELECT * INTO v_ref_leg FROM car_trip_legs
   WHERE id = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0101 leg not found'; END IF;
  SELECT * INTO v_ref_trip FROM car_trips
   WHERE id = '2ba73b16-955a-40aa-b6fd-c3662f72a6af' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Apply aborted: 0101 trip not found'; END IF;

  -- 2. Re-check the exact pre-correction state while locked.
  IF v_ref_req.status <> 'COMPLETED' OR v_ref_req."sharedTripId" <> c_shared
     OR v_ref_req."updatedAt" <> TIMESTAMP '2026-12-29 10:06:56.887' THEN
    RAISE EXCEPTION 'Apply aborted: 0101 request state mismatch';
  END IF;
  IF v_ref_asg."departedAt" IS DISTINCT FROM c_depart
     OR v_ref_asg."driverBackAtOfficeAt" IS DISTINCT FROM c_back
     OR v_ref_asg."releasedAt" IS DISTINCT FROM c_release
     OR v_ref_asg."startOdoKm" IS DISTINCT FROM 235888
     OR v_ref_asg."endOdoKm" IS DISTINCT FROM 235930
     OR v_ref_asg."vehicleId" <> c_vehicle OR v_ref_asg."driverId" <> c_driver THEN
    RAISE EXCEPTION 'Apply aborted: 0101 assignment state mismatch';
  END IF;
  IF v_ref_leg.status <> 'COMPLETED'
     OR v_ref_leg."departedAt" IS DISTINCT FROM c_depart
     OR v_ref_leg."driverBackAtOfficeAt" IS DISTINCT FROM c_back THEN
    RAISE EXCEPTION 'Apply aborted: 0101 leg state mismatch';
  END IF;
  IF v_ref_trip.status <> 'COMPLETED'
     OR v_ref_trip."startMileage" IS DISTINCT FROM 235888
     OR v_ref_trip."endMileage" IS DISTINCT FROM 235930 THEN
    RAISE EXCEPTION 'Apply aborted: 0101 trip state mismatch';
  END IF;

  IF v_req."requestId" <> c_req_doc OR v_req.status <> 'IN_PROGRESS'
     OR v_req."sharedTripId" <> c_shared
     OR v_req."updatedAt" <> TIMESTAMP '2026-12-29 06:40:17.127' THEN
    RAISE EXCEPTION 'Apply aborted: 0102 request is not in expected pre-state';
  END IF;
  IF v_asg."carRequestId" <> c_req_0102 OR v_asg."requestId" <> c_req_doc
     OR v_asg."vehicleId" <> c_vehicle OR v_asg."driverId" <> c_driver
     OR v_asg."activeLegId" <> c_leg_0102 THEN
    RAISE EXCEPTION 'Apply aborted: 0102 assignment links mismatch';
  END IF;
  IF v_asg."releasedAt" IS NOT NULL OR v_asg."departedAt" IS NOT NULL
     OR v_asg."driverBackAtOfficeAt" IS NOT NULL
     OR v_asg."startOdoKm" IS DISTINCT FROM 235888
     OR v_asg."endOdoKm" IS DISTINCT FROM 235930
     OR v_asg."estimatedReturnAt" IS DISTINCT FROM TIMESTAMP '2026-12-29 11:00:00' THEN
    RAISE EXCEPTION 'Apply aborted: 0102 assignment is not open as expected';
  END IF;
  IF v_leg.status <> 'COMPLETED'
     OR v_leg."assignmentId" <> c_asg_0102
     OR v_leg."carRequestId" <> c_req_0102
     OR v_leg."releasedAt" IS NOT NULL
     OR v_leg."departedAt" IS NOT NULL
     OR v_leg."driverBackAtOfficeAt" IS NOT NULL
     OR v_leg."startOdoKm" IS DISTINCT FROM 235888
     OR v_leg."endOdoKm" IS DISTINCT FROM 235930 THEN
    RAISE EXCEPTION 'Apply aborted: 0102 leg is not COMPLETED with missing stamps';
  END IF;
  IF v_trip.status <> 'COMPLETED'
     OR v_trip."assignmentId" <> c_asg_0102
     OR v_trip."legId" <> c_leg_0102
     OR v_trip."startMileage" IS DISTINCT FROM 235888
     OR v_trip."endMileage" IS DISTINCT FROM 235930
     OR v_trip."completedAt" IS DISTINCT FROM TIMESTAMP '2026-12-29 10:06:52.587' THEN
    RAISE EXCEPTION 'Apply aborted: 0102 trip is not in expected COMPLETED state';
  END IF;
  IF v_drv.status <> 'ON_TRIP' THEN
    RAISE EXCEPTION 'Apply aborted: driver is not ON_TRIP';
  END IF;
  IF v_veh."vehicleNo" <> '4E2241' OR v_veh.status <> 'AVAILABLE'
     OR v_veh."currentMileage" IS DISTINCT FROM 235930 THEN
    RAISE EXCEPTION 'Apply aborted: vehicle is not AVAILABLE at 235930';
  END IF;

  IF (SELECT count(*) FROM car_assignments
      WHERE "releasedAt" IS NULL
        AND id <> c_asg_0102
        AND ("vehicleId" = c_vehicle OR "driverId" = c_driver)) <> 0 THEN
    RAISE EXCEPTION 'Apply aborted: another open assignment exists for vehicle/driver';
  END IF;
  IF (SELECT count(*) FROM car_assignments a
      JOIN car_requests r ON r.id = a."carRequestId"
      WHERE r."sharedTripId" = c_shared AND a."releasedAt" IS NULL) <> 1 THEN
    RAISE EXCEPTION 'Apply aborted: shared group open assignment count is not 1';
  END IF;
  IF (SELECT count(*) FROM audit_logs
      WHERE id = c_audit_id
         OR (action = 'CAR_TRIP_DATA_CORRECTION' AND "recordId" = c_req_doc::text)) <> 0 THEN
    RAISE EXCEPTION 'Apply aborted: correction audit row already exists';
  END IF;

  -- 3. Capture old values for audit (full row images).
  v_old := jsonb_build_object(
    'request', to_jsonb(v_req),
    'assignment', to_jsonb(v_asg),
    'leg', to_jsonb(v_leg),
    'trip', to_jsonb(v_trip),
    'driver', to_jsonb(v_drv),
    'vehicle', to_jsonb(v_veh)
  );

  -- 4. Guarded updates (each must affect exactly 1 row).
  UPDATE car_assignments
     SET "departedAt" = c_depart,
         "driverBackAtOfficeAt" = c_back,
         "releasedAt" = c_release
   WHERE id = c_asg_0102
     AND "releasedAt" IS NULL
     AND "departedAt" IS NULL
     AND "driverBackAtOfficeAt" IS NULL
     AND "startOdoKm" = 235888
     AND "endOdoKm" = 235930
     AND "vehicleId" = c_vehicle
     AND "driverId" = c_driver;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Apply aborted: car_assignments update affected % rows (expected 1)', n; END IF;

  UPDATE car_trip_legs
     SET "departedAt" = c_depart,
         "driverBackAtOfficeAt" = c_back,
         "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE id = c_leg_0102
     AND status = 'COMPLETED'
     AND "departedAt" IS NULL
     AND "driverBackAtOfficeAt" IS NULL
     AND "startOdoKm" = 235888
     AND "endOdoKm" = 235930;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Apply aborted: car_trip_legs update affected % rows (expected 1)', n; END IF;

  UPDATE car_requests
     SET status = 'COMPLETED',
         "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE id = c_req_0102
     AND "requestId" = c_req_doc
     AND status = 'IN_PROGRESS'
     AND "sharedTripId" = c_shared;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Apply aborted: car_requests update affected % rows (expected 1)', n; END IF;

  UPDATE drivers
     SET status = 'AVAILABLE',
         "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE id = c_driver
     AND status = 'ON_TRIP';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Apply aborted: drivers update affected % rows (expected 1)', n; END IF;

  -- 5. One audit row (fixed id for exact rollback identification).
  v_new := jsonb_build_object(
    'docNumber', 'CAR-202612-0102',
    'sharedTripId', c_shared::text,
    'reason', 'Legacy shared Back at Office closed sibling trip/leg without member Depart/Back/release stamps',
    'planReference', 'docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8',
    'approvedBy', c_operator,
    'reference0101', jsonb_build_object(
      'docNumber', 'CAR-202612-0101',
      'requestId', v_ref_req."requestId",
      'carRequestId', v_ref_req.id,
      'departedAt', c_depart,
      'driverBackAtOfficeAt', c_back,
      'releasedAt', c_release
    ),
    'corrected', jsonb_build_object(
      'requestStatus', 'COMPLETED',
      'departedAt', c_depart,
      'driverBackAtOfficeAt', c_back,
      'releasedAt', c_release,
      'driverStatus', 'AVAILABLE'
    )
  );

  INSERT INTO audit_logs (
    id, "userId", username, action, module, "recordId",
    "oldValue", "newValue", severity, "createdAt"
  ) VALUES (
    c_audit_id,
    (SELECT id FROM users WHERE username = c_operator LIMIT 1),
    c_operator,
    'CAR_TRIP_DATA_CORRECTION',
    'CARS',
    c_req_doc::text,
    v_old,
    v_new,
    'WARNING',
    (now() AT TIME ZONE 'UTC')
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Apply aborted: audit insert affected % rows (expected 1)', n; END IF;

  -- 6. In-transaction post-checks before COMMIT.
  IF (SELECT count(*) FROM car_requests
      WHERE id IN (c_req_0102, '1d460d2b-e591-41fa-a805-f1368514c8a8')
        AND status = 'COMPLETED') <> 2 THEN
    RAISE EXCEPTION 'Post-check failed: both requests are not COMPLETED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = c_asg_0102
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
      AND "releasedAt" = c_release
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 assignment stamps not corrected'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = c_leg_0102
      AND status = 'COMPLETED'
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 leg stamps not backfilled or status changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trips
    WHERE id = c_trip_0102
      AND status = 'COMPLETED'
      AND "startMileage" = 235888 AND "endMileage" = 235930
      AND "startedAt" = TIMESTAMP '2026-12-29 06:42:49.069'
      AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.587'
  ) THEN RAISE EXCEPTION 'Post-check failed: 0102 trip changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM drivers WHERE id = c_driver AND status = 'AVAILABLE'
  ) THEN RAISE EXCEPTION 'Post-check failed: driver is not AVAILABLE'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vehicles
    WHERE id = c_vehicle AND status = 'AVAILABLE' AND "currentMileage" = 235930
  ) THEN RAISE EXCEPTION 'Post-check failed: vehicle status/mileage changed'; END IF;
  IF (SELECT count(*) FROM car_assignments a
      JOIN car_requests r ON r.id = a."carRequestId"
      WHERE r."sharedTripId" = c_shared AND a."releasedAt" IS NULL) <> 0 THEN
    RAISE EXCEPTION 'Post-check failed: shared group still has an open assignment';
  END IF;
  IF (SELECT count(*) FROM car_assignments
      WHERE "releasedAt" IS NULL
        AND ("vehicleId" = c_vehicle OR "driverId" = c_driver)) <> 0 THEN
    RAISE EXCEPTION 'Post-check failed: vehicle/driver still has an open assignment';
  END IF;
  IF (SELECT count(*) FROM audit_logs
      WHERE id = c_audit_id AND action = 'CAR_TRIP_DATA_CORRECTION'
        AND module = 'CARS' AND "recordId" = c_req_doc::text
        AND severity = 'WARNING') <> 1 THEN
    RAISE EXCEPTION 'Post-check failed: correction audit row missing';
  END IF;
  -- No notification for 0101/0102 created at/after the correction audit timestamp.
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
  ) THEN RAISE EXCEPTION 'Post-check failed: a notification was created for 0101/0102 during correction'; END IF;

  RAISE NOTICE 'Apply checks passed; committing correction (rows updated: assignment 1, leg 1, request 1, driver 1, audit 1)';
END $do$;

COMMIT;

SELECT 'APPLY' AS step, 'COMMITTED' AS result;
