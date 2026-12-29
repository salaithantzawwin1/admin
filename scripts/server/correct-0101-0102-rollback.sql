-- AMS car trip data correction: CAR-202612-0101 / CAR-202612-0102
-- Step 5/5: ROLLBACK (single transaction; restores exact pre-correction rows)
-- Plan: docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8
--
-- Restores ONLY the rows changed by correct-0101-0102-apply.sql from the
-- backup schema, and deletes ONLY the fixed-id correction audit row.
-- Does not touch 0101, trip mirror, odometer, notifications, or any other audit.
-- With Production still on build 4b8418a, rolling back restores the stale open
-- 0102 and its reminders; use only for an incident decision after approval.
--
-- Production run (after approval):
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 \
--     -f - < scripts/server/correct-0101-0102-rollback.sql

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
  c_depart timestamp := TIMESTAMP '2026-12-29 06:43:07.599';
  c_back timestamp := TIMESTAMP '2026-12-29 10:06:53.083';
  c_release timestamp := TIMESTAMP '2026-12-29 10:06:56.896';
  n int;
BEGIN
  -- 0. Backup must exist.
  IF to_regclass('car_correction_0102_backup.backup_info') IS NULL
     OR to_regclass('car_correction_0102_backup.car_requests_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_assignments_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_trip_legs_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.car_trips_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.drivers_bak') IS NULL
     OR to_regclass('car_correction_0102_backup.vehicles_bak') IS NULL THEN
    RAISE EXCEPTION 'Rollback aborted: backup schema/tables missing';
  END IF;

  -- 1. Lock rows and confirm the corrected (post-apply) state.
  PERFORM 1 FROM car_requests WHERE id = c_req_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Rollback aborted: 0102 car_request not found'; END IF;
  PERFORM 1 FROM car_assignments WHERE id = c_asg_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Rollback aborted: 0102 assignment not found'; END IF;
  PERFORM 1 FROM car_trip_legs WHERE id = c_leg_0102 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Rollback aborted: 0102 leg not found'; END IF;
  PERFORM 1 FROM drivers WHERE id = c_driver FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Rollback aborted: driver not found'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM car_requests
    WHERE id = c_req_0102 AND status = 'COMPLETED'
      AND "requestId" = c_req_doc AND "sharedTripId" = c_shared
  ) THEN RAISE EXCEPTION 'Rollback aborted: 0102 request is not in corrected COMPLETED state'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_assignments
    WHERE id = c_asg_0102
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
      AND "releasedAt" = c_release
  ) THEN RAISE EXCEPTION 'Rollback aborted: 0102 assignment is not in corrected state'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs
    WHERE id = c_leg_0102 AND status = 'COMPLETED'
      AND "departedAt" = c_depart
      AND "driverBackAtOfficeAt" = c_back
  ) THEN RAISE EXCEPTION 'Rollback aborted: 0102 leg is not in corrected state'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM drivers WHERE id = c_driver AND status = 'AVAILABLE'
  ) THEN RAISE EXCEPTION 'Rollback aborted: driver is not AVAILABLE'; END IF;
  IF (SELECT count(*) FROM audit_logs
      WHERE id = c_audit_id AND action = 'CAR_TRIP_DATA_CORRECTION'
        AND module = 'CARS' AND "recordId" = c_req_doc::text) <> 1 THEN
    RAISE EXCEPTION 'Rollback aborted: correction audit row not found exactly once';
  END IF;

  -- Backup must hold the original pre-correction values.
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_requests_bak
    WHERE id = c_req_0102 AND status = 'IN_PROGRESS'
      AND "updatedAt" = TIMESTAMP '2026-12-29 06:40:17.127'
  ) THEN RAISE EXCEPTION 'Rollback aborted: backup 0102 request is not the original IN_PROGRESS row'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_assignments_bak
    WHERE id = c_asg_0102 AND "releasedAt" IS NULL
      AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL
  ) THEN RAISE EXCEPTION 'Rollback aborted: backup 0102 assignment is not the original open row'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_trip_legs_bak
    WHERE id = c_leg_0102 AND status = 'COMPLETED'
      AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL
      AND "updatedAt" = TIMESTAMP '2026-12-29 10:06:52.599'
  ) THEN RAISE EXCEPTION 'Rollback aborted: backup 0102 leg is not the original row'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.drivers_bak
    WHERE id = c_driver AND status = 'ON_TRIP'
  ) THEN RAISE EXCEPTION 'Rollback aborted: backup driver is not ON_TRIP'; END IF;

  -- 2. Restore exact pre-correction values from backup.
  UPDATE car_requests r
     SET status = b.status,
         "updatedAt" = b."updatedAt"
    FROM car_correction_0102_backup.car_requests_bak b
   WHERE r.id = b.id AND r.id = c_req_0102;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Rollback aborted: car_requests restore affected % rows', n; END IF;

  UPDATE car_assignments a
     SET "departedAt" = b."departedAt",
         "driverBackAtOfficeAt" = b."driverBackAtOfficeAt",
         "releasedAt" = b."releasedAt"
    FROM car_correction_0102_backup.car_assignments_bak b
   WHERE a.id = b.id AND a.id = c_asg_0102;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Rollback aborted: car_assignments restore affected % rows', n; END IF;

  UPDATE car_trip_legs l
     SET "departedAt" = b."departedAt",
         "driverBackAtOfficeAt" = b."driverBackAtOfficeAt",
         "updatedAt" = b."updatedAt"
    FROM car_correction_0102_backup.car_trip_legs_bak b
   WHERE l.id = b.id AND l.id = c_leg_0102;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Rollback aborted: car_trip_legs restore affected % rows', n; END IF;

  UPDATE drivers d
     SET status = b.status,
         "updatedAt" = b."updatedAt"
    FROM car_correction_0102_backup.drivers_bak b
   WHERE d.id = b.id AND d.id = c_driver;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Rollback aborted: drivers restore affected % rows', n; END IF;

  -- Delete ONLY the correction audit row inserted by apply.
  DELETE FROM audit_logs
   WHERE id = c_audit_id
     AND action = 'CAR_TRIP_DATA_CORRECTION'
     AND module = 'CARS'
     AND "recordId" = c_req_doc::text;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'Rollback aborted: correction audit delete affected % rows', n; END IF;

  -- 3. Verify restored state matches backup exactly and other rows are untouched.
  IF NOT EXISTS (
    SELECT 1 FROM car_requests r
    JOIN car_correction_0102_backup.car_requests_bak b ON b.id = r.id
    WHERE r.id = c_req_0102 AND r.status = 'IN_PROGRESS'
      AND r.status = b.status AND r."updatedAt" = b."updatedAt"
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: 0102 request not restored'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_assignments a
    JOIN car_correction_0102_backup.car_assignments_bak b ON b.id = a.id
    WHERE a.id = c_asg_0102
      AND a."departedAt" IS NULL AND a."driverBackAtOfficeAt" IS NULL AND a."releasedAt" IS NULL
      AND a."startOdoKm" = 235888 AND a."endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: 0102 assignment not restored'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trip_legs l
    JOIN car_correction_0102_backup.car_trip_legs_bak b ON b.id = l.id
    WHERE l.id = c_leg_0102 AND l.status = 'COMPLETED'
      AND l."departedAt" IS NULL AND l."driverBackAtOfficeAt" IS NULL
      AND l."updatedAt" = b."updatedAt"
      AND l."startOdoKm" = 235888 AND l."endOdoKm" = 235930
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: 0102 leg not restored'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM drivers d
    JOIN car_correction_0102_backup.drivers_bak b ON b.id = d.id
    WHERE d.id = c_driver AND d.status = 'ON_TRIP'
      AND d.status = b.status AND d."updatedAt" = b."updatedAt"
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: driver not restored'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_trips t
    JOIN car_correction_0102_backup.car_trips_bak b ON b.id = t.id
    WHERE t.id = c_trip_0102 AND t.status = 'COMPLETED'
      AND t."startMileage" = b."startMileage" AND t."endMileage" = b."endMileage"
      AND t."completedAt" = b."completedAt"
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: 0102 trip changed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vehicles v
    JOIN car_correction_0102_backup.vehicles_bak b ON b.id = v.id
    WHERE v.id = c_vehicle AND v.status = b.status
      AND v."currentMileage" = b."currentMileage"
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: vehicle changed'; END IF;
  IF EXISTS (
    SELECT 1 FROM car_requests r
    JOIN car_correction_0102_backup.car_requests_bak b ON b.id = r.id
    WHERE r.id = '1d460d2b-e591-41fa-a805-f1368514c8a8'
      AND (r.status <> b.status OR r."updatedAt" <> b."updatedAt")
  ) THEN RAISE EXCEPTION 'Rollback post-check failed: 0101 request changed'; END IF;
  IF (SELECT count(*) FROM audit_logs
      WHERE id = c_audit_id
         OR (action = 'CAR_TRIP_DATA_CORRECTION' AND "recordId" = c_req_doc::text)) <> 0 THEN
    RAISE EXCEPTION 'Rollback post-check failed: correction audit row still exists';
  END IF;
  IF (SELECT count(*) FROM car_assignments
      WHERE "releasedAt" IS NULL
        AND id = c_asg_0102) <> 1 THEN
    RAISE EXCEPTION 'Rollback post-check failed: 0102 assignment is not open again';
  END IF;

  RAISE NOTICE 'Rollback checks passed; committing restore (request 1, assignment 1, leg 1, driver 1, audit delete 1)';
END $do$;

COMMIT;

SELECT 'ROLLBACK' AS step, 'COMMITTED' AS result;
