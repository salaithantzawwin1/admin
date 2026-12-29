-- AMS car trip data correction: CAR-202612-0101 / CAR-202612-0102
-- Step 1/5: BACKUP (run before precondition and apply)
-- Plan: docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md section 24.8
--
-- PRODUCTION USE REQUIRES EXPLICIT USER/BUSINESS APPROVAL.
-- Testing dry-run only: docker exec ams-test-db-1 ...
-- Production run (after approval):
--   cd /opt/admin
--   docker exec ams-db-1 pg_dump -U ams -d ams -Fc \
--     > /opt/admin/backups/ams-before-0102-$(date +%Y%m%d-%H%M%S).dump
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 \
--     -f - < scripts/server/correct-0101-0102-backup.sql
--
-- Creates schema car_correction_0102_backup with exact copies of the affected
-- rows (0101 reference + 0102 target + driver + vehicle). Refuses to overwrite
-- an existing backup schema. Keeps backup until business sign-off.

\set ON_ERROR_STOP on
\pset pager off

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'car_correction_0102_backup') THEN
    RAISE EXCEPTION 'Backup schema car_correction_0102_backup already exists; refusing to overwrite';
  END IF;
END $$;

CREATE SCHEMA car_correction_0102_backup;

CREATE TABLE car_correction_0102_backup.car_requests_bak AS
SELECT * FROM car_requests
WHERE id IN ('1d460d2b-e591-41fa-a805-f1368514c8a8', '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8');

CREATE TABLE car_correction_0102_backup.car_assignments_bak AS
SELECT * FROM car_assignments
WHERE id IN ('a1a98040-c231-4ccf-a915-5747eff369a4', 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd');

CREATE TABLE car_correction_0102_backup.car_trip_legs_bak AS
SELECT * FROM car_trip_legs
WHERE id IN ('1af97b2b-ebe7-4244-91e1-dc6cc77acdcb', 'f664117d-7611-4764-814c-dfc63a656883');

CREATE TABLE car_correction_0102_backup.car_trips_bak AS
SELECT * FROM car_trips
WHERE id IN ('2ba73b16-955a-40aa-b6fd-c3662f72a6af', '6d7c67aa-d9cd-4cf0-87a7-28948a752670');

CREATE TABLE car_correction_0102_backup.drivers_bak AS
SELECT * FROM drivers
WHERE id = '58fb88d0-82c2-49bd-858b-fe97c3fe0216';

CREATE TABLE car_correction_0102_backup.vehicles_bak AS
SELECT * FROM vehicles
WHERE id = 'c35f693f-20be-47f0-b624-39e2c2cd456b';

CREATE TABLE car_correction_0102_backup.backup_info AS
SELECT
  (now() AT TIME ZONE 'UTC') AS "createdAt",
  current_database() AS database,
  current_user AS "dbUser",
  (SELECT count(*) FROM notifications) AS notifications_before,
  (SELECT count(*) FROM audit_logs) AS audits_before;

DO $$
DECLARE
  n int;
BEGIN
  IF (SELECT count(*) FROM car_correction_0102_backup.car_requests_bak) <> 2 THEN
    RAISE EXCEPTION 'Backup car_requests count mismatch';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.car_assignments_bak) <> 2 THEN
    RAISE EXCEPTION 'Backup car_assignments count mismatch';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.car_trip_legs_bak) <> 2 THEN
    RAISE EXCEPTION 'Backup car_trip_legs count mismatch';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.car_trips_bak) <> 2 THEN
    RAISE EXCEPTION 'Backup car_trips count mismatch';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.drivers_bak) <> 1 THEN
    RAISE EXCEPTION 'Backup drivers count mismatch';
  END IF;
  IF (SELECT count(*) FROM car_correction_0102_backup.vehicles_bak) <> 1 THEN
    RAISE EXCEPTION 'Backup vehicles count mismatch';
  END IF;

  -- Backup must contain the expected pre-correction state.
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_requests_bak
    WHERE id = '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8'
      AND "requestId" = 'e8ee23fb-7559-4b9b-887f-d09e4293ca72'
      AND status = 'IN_PROGRESS'
      AND "updatedAt" = TIMESTAMP '2026-12-29 06:40:17.127'
  ) THEN
    RAISE EXCEPTION 'Backup 0102 request is not in expected pre-correction state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_assignments_bak
    WHERE id = 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd'
      AND "releasedAt" IS NULL AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN
    RAISE EXCEPTION 'Backup 0102 assignment is not in expected pre-correction state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_trip_legs_bak
    WHERE id = 'f664117d-7611-4764-814c-dfc63a656883'
      AND status = 'COMPLETED'
      AND "departedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL
      AND "startOdoKm" = 235888 AND "endOdoKm" = 235930
  ) THEN
    RAISE EXCEPTION 'Backup 0102 leg is not in expected pre-correction state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.car_trips_bak
    WHERE id = '6d7c67aa-d9cd-4cf0-87a7-28948a752670'
      AND status = 'COMPLETED'
      AND "startMileage" = 235888 AND "endMileage" = 235930
      AND "completedAt" = TIMESTAMP '2026-12-29 10:06:52.587'
  ) THEN
    RAISE EXCEPTION 'Backup 0102 trip is not in expected pre-correction state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.drivers_bak
    WHERE id = '58fb88d0-82c2-49bd-858b-fe97c3fe0216' AND status = 'ON_TRIP'
  ) THEN
    RAISE EXCEPTION 'Backup driver is not ON_TRIP';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM car_correction_0102_backup.vehicles_bak
    WHERE id = 'c35f693f-20be-47f0-b624-39e2c2cd456b'
      AND "vehicleNo" = '4E2241' AND status = 'AVAILABLE' AND "currentMileage" = 235930
  ) THEN
    RAISE EXCEPTION 'Backup vehicle is not AVAILABLE at 235930';
  END IF;
END $$;

SELECT 'BACKUP' AS step, count(*) AS rows, min("createdAt") AS "createdAt"
FROM car_correction_0102_backup.backup_info;

COMMIT;
