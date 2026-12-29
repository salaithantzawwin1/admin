#!/usr/bin/env bash
# Dry-run the §24.8 CAR-202612-0101 / 0102 correction + rollback SQL on the
# TESTING database only (ams-test-db-1). It creates an isolated fixture that
# matches the Production pre-correction snapshot, then runs:
#   backup -> precondition -> apply -> duplicate apply must fail -> postcheck
#   -> rollback -> precondition again -> postcheck must fail -> cleanup
# It never connects to the Production database (ams-db-1).
set -euo pipefail

DB=ams-test-db-1
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$DB" != "ams-test-db-1" ]; then
  echo "Refusing: dry-run can only use ams-test-db-1"; exit 2
fi
if [ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null || true)" != "true" ]; then
  echo "Refusing: $DB is not running"; exit 2
fi

q() { docker exec "$DB" psql -U ams -d ams -Atc "$1" | tr -d '\r\n'; }
psqlf() { docker exec -i "$DB" psql -U ams -d ams -v ON_ERROR_STOP=1 "$@"; }

baseline() {
  q "select (select count(*) from request_documents)||'/'||(select count(*) from car_assignments)||'/'||(select count(*) from car_trip_legs)||'/'||(select count(*) from car_trips)||'/'||(select count(*) from notifications)||'/'||(select count(*) from audit_logs)"
}

BEFORE="$(baseline)"
echo "Testing baseline (docs/asg/legs/trips/notifs/audits): $BEFORE"

if [ "$(q "select count(*) from car_requests where \"requestId\" in ('4dee25cd-38bf-41ba-80d0-174e27f21cc2','e8ee23fb-7559-4b9b-887f-d09e4293ca72')")" != "0" ] \
   || [ "$(q "select count(*) from drivers where id='58fb88d0-82c2-49bd-858b-fe97c3fe0216'")" != "0" ] \
   || [ "$(q "select count(*) from vehicles where id='c35f693f-20be-47f0-b624-39e2c2cd456b'")" != "0" ] \
   || [ "$(q "select count(*) from pg_namespace where nspname='car_correction_0102_backup'")" != "0" ]; then
  echo "Refusing: fixture IDs or backup schema already exist on Testing"; exit 2
fi

SYSADMIN_ID="$(q "select id from users where username='sysadmin' limit 1")"
REQUESTER_ID="$(q "select id from users where username='employee1' limit 1")"
[ -n "$SYSADMIN_ID" ] && [ -n "$REQUESTER_ID" ] || { echo "Missing Testing users"; exit 2; }

cleanup() {
  docker exec -i "$DB" psql -U ams -d ams -v ON_ERROR_STOP=0 >/dev/null 2>&1 <<SQL || true
BEGIN;
DELETE FROM car_trips WHERE id IN ('2ba73b16-955a-40aa-b6fd-c3662f72a6af','6d7c67aa-d9cd-4cf0-87a7-28948a752670');
DELETE FROM car_trip_legs WHERE id IN ('1af97b2b-ebe7-4244-91e1-dc6cc77acdcb','f664117d-7611-4764-814c-dfc63a656883');
DELETE FROM car_assignments WHERE id IN ('a1a98040-c231-4ccf-a915-5747eff369a4','aabb6ead-cd79-446b-bf9e-3615fbc11ddd');
DELETE FROM car_requests WHERE id IN ('1d460d2b-e591-41fa-a805-f1368514c8a8','9755d954-16e9-4b7d-8f8a-e5ddc9d46af8');
DELETE FROM request_documents WHERE id IN ('4dee25cd-38bf-41ba-80d0-174e27f21cc2','e8ee23fb-7559-4b9b-887f-d09e4293ca72');
DELETE FROM notifications WHERE "requestId" IN ('4dee25cd-38bf-41ba-80d0-174e27f21cc2','e8ee23fb-7559-4b9b-887f-d09e4293ca72','CAR-202612-0101','CAR-202612-0102','1d460d2b-e591-41fa-a805-f1368514c8a8','9755d954-16e9-4b7d-8f8a-e5ddc9d46af8');
DELETE FROM audit_logs WHERE id='01010102-0000-4000-8000-010101020102' OR (action='CAR_TRIP_DATA_CORRECTION' AND "recordId" IN ('e8ee23fb-7559-4b9b-887f-d09e4293ca72','4dee25cd-38bf-41ba-80d0-174e27f21cc2'));
DELETE FROM drivers WHERE id='58fb88d0-82c2-49bd-858b-fe97c3fe0216';
DELETE FROM vehicles WHERE id='c35f693f-20be-47f0-b624-39e2c2cd456b';
DROP SCHEMA IF EXISTS car_correction_0102_backup CASCADE;
COMMIT;
SQL
}
trap cleanup EXIT

# --- Isolated fixture mirroring the Production pre-correction snapshot ---
docker exec -i "$DB" psql -U ams -d ams -v ON_ERROR_STOP=1 <<SQL
BEGIN;
INSERT INTO drivers (id, name, phone, "licenseNo", status, "createdAt", "updatedAt")
VALUES ('58fb88d0-82c2-49bd-858b-fe97c3fe0216', 'Kyaw Thiha Maw', '09-450001111', 'DL-12345', 'ON_TRIP',
        TIMESTAMP '2026-09-17 06:24:10.285', TIMESTAMP '2026-12-29 11:08:57.738');
INSERT INTO vehicles (id, "vehicleNo", "vehicleType", "brandModel", capacity, "currentMileage", status,
                      "createdAt", "updatedAt", make, model, year, "fuelType")
VALUES ('c35f693f-20be-47f0-b624-39e2c2cd456b', '4E2241', 'VAN', 'Toyota Probox / 2007 (1298CC)', 4, 235930, 'AVAILABLE',
        TIMESTAMP '2026-09-28 05:19:53.813', TIMESTAMP '2026-12-29 10:06:56.859', 'Toyota', 'Probox', 2007, 'PETROL');
INSERT INTO request_documents (id, "docNumber", "docType", title, status, "requesterId", "createdAt", "updatedAt")
VALUES
 ('4dee25cd-38bf-41ba-80d0-174e27f21cc2', 'CAR-202612-0101', 'CAR_REQUEST', 'Car to Tamwe', 'COMPLETED',
  '$REQUESTER_ID', TIMESTAMP '2026-12-29 03:18:05.431', TIMESTAMP '2026-12-29 10:06:56.891'),
 ('e8ee23fb-7559-4b9b-887f-d09e4293ca72', 'CAR-202612-0102', 'CAR_REQUEST', 'Car to Thitsar Shop', 'IN_PROGRESS',
  '$REQUESTER_ID', TIMESTAMP '2026-12-29 04:14:41.427', TIMESTAMP '2026-12-29 06:39:00.629');
INSERT INTO car_requests (id, "requestId", passengers, destination, purpose, "startDate", "endDate", "timeSlot",
                          "pickupLocation", status, "vehicleId", "driverId", "createdAt", "updatedAt",
                          "sharedTripId", "driverRequired")
VALUES
 ('1d460d2b-e591-41fa-a805-f1368514c8a8', '4dee25cd-38bf-41ba-80d0-174e27f21cc2', 2, 'Tamwe', '',
  TIMESTAMP '2026-12-29 06:30:00', TIMESTAMP '2026-12-29 09:00:00', 'HALF_DAY_PM', 'GLG', 'COMPLETED',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216',
  TIMESTAMP '2026-12-29 03:18:05.434', TIMESTAMP '2026-12-29 10:06:56.887',
  '8e11603c-1cd8-46d7-b67f-9e320b695100', true),
 ('9755d954-16e9-4b7d-8f8a-e5ddc9d46af8', 'e8ee23fb-7559-4b9b-887f-d09e4293ca72', 2, 'Thitsar Shop', 'Expenses Check',
  TIMESTAMP '2026-12-29 06:31:00', TIMESTAMP '2026-12-29 10:00:00', 'CUSTOM_HOURS', 'GLG', 'IN_PROGRESS',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216',
  TIMESTAMP '2026-12-29 04:14:41.428', TIMESTAMP '2026-12-29 06:40:17.127',
  '8e11603c-1cd8-46d7-b67f-9e320b695100', true);
INSERT INTO car_assignments (id, "requestId", "vehicleId", "driverId", "assignedById", "assignedAt",
                             "releasedAt", "carRequestId", "driverNotedAt", "driverArrivedAt",
                             "driverBackAtOfficeAt", "estimatedReturnAt", "startOdoKm", "endOdoKm",
                             "activeLegId", "departedAt")
VALUES
 ('a1a98040-c231-4ccf-a915-5747eff369a4', '4dee25cd-38bf-41ba-80d0-174e27f21cc2',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216', '$SYSADMIN_ID',
  TIMESTAMP '2026-12-29 06:40:17.144', TIMESTAMP '2026-12-29 10:06:56.896',
  '1d460d2b-e591-41fa-a805-f1368514c8a8', TIMESTAMP '2026-12-29 06:42:12.868',
  TIMESTAMP '2026-12-29 06:42:55.831', TIMESTAMP '2026-12-29 10:06:53.083', NULL,
  235888, 235930, NULL, TIMESTAMP '2026-12-29 06:43:07.599'),
 ('aabb6ead-cd79-446b-bf9e-3615fbc11ddd', 'e8ee23fb-7559-4b9b-887f-d09e4293ca72',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216', '$SYSADMIN_ID',
  TIMESTAMP '2026-12-29 06:39:00.626', NULL,
  '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8', TIMESTAMP '2026-12-29 06:39:53.647',
  TIMESTAMP '2026-12-29 06:42:49.192', NULL, TIMESTAMP '2026-12-29 11:00:00',
  235888, 235930, NULL, NULL);
INSERT INTO car_trip_legs (id, "requestId", "carRequestId", "assignmentId", seq, status, "vehicleId",
                           "driverId", "assignedById", "assignedAt", "releasedAt", "driverNotedAt",
                           "driverArrivedAt", "driverBackAtOfficeAt", "estimatedReturnAt",
                           "startOdoKm", "endOdoKm", "createdAt", "updatedAt", "departedAt", "odoStatus")
VALUES
 ('1af97b2b-ebe7-4244-91e1-dc6cc77acdcb', '4dee25cd-38bf-41ba-80d0-174e27f21cc2',
  '1d460d2b-e591-41fa-a805-f1368514c8a8', 'a1a98040-c231-4ccf-a915-5747eff369a4', 1, 'COMPLETED',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216', '$SYSADMIN_ID',
  TIMESTAMP '2026-12-29 06:30:00.000', TIMESTAMP '2026-12-29 10:06:56.896',
  TIMESTAMP '2026-12-29 06:42:12.868', TIMESTAMP '2026-12-29 06:42:55.831',
  TIMESTAMP '2026-12-29 10:06:53.083', NULL, 235888, 235930,
  TIMESTAMP '2026-12-29 06:30:00.000', TIMESTAMP '2026-12-29 10:06:57.829',
  TIMESTAMP '2026-12-29 06:43:07.599', 'ACTIVE'),
 ('f664117d-7611-4764-814c-dfc63a656883', 'e8ee23fb-7559-4b9b-887f-d09e4293ca72',
  '9755d954-16e9-4b7d-8f8a-e5ddc9d46af8', 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd', 1, 'COMPLETED',
  'c35f693f-20be-47f0-b624-39e2c2cd456b', '58fb88d0-82c2-49bd-858b-fe97c3fe0216', '$SYSADMIN_ID',
  TIMESTAMP '2026-12-29 06:39:00.626', NULL,
  TIMESTAMP '2026-12-29 06:39:53.647', TIMESTAMP '2026-12-29 06:42:49.192',
  NULL, NULL, 235888, 235930,
  TIMESTAMP '2026-12-29 06:39:00.626', TIMESTAMP '2026-12-29 10:06:52.599',
  NULL, 'ACTIVE');
UPDATE car_assignments SET "activeLegId" = '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'
WHERE id = 'a1a98040-c231-4ccf-a915-5747eff369a4';
UPDATE car_assignments SET "activeLegId" = 'f664117d-7611-4764-814c-dfc63a656883'
WHERE id = 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd';
INSERT INTO car_trips (id, "assignmentId", status, "startMileage", "endMileage", "startedAt", "completedAt",
                       "createdAt", "updatedAt", "legId")
VALUES
 ('2ba73b16-955a-40aa-b6fd-c3662f72a6af', 'a1a98040-c231-4ccf-a915-5747eff369a4', 'COMPLETED', 235888, 235930,
  TIMESTAMP '2026-12-29 06:42:49.069', TIMESTAMP '2026-12-29 10:06:52.534',
  TIMESTAMP '2026-12-29 06:42:49.073', TIMESTAMP '2026-12-29 10:06:57.835',
  '1af97b2b-ebe7-4244-91e1-dc6cc77acdcb'),
 ('6d7c67aa-d9cd-4cf0-87a7-28948a752670', 'aabb6ead-cd79-446b-bf9e-3615fbc11ddd', 'COMPLETED', 235888, 235930,
  TIMESTAMP '2026-12-29 06:42:49.069', TIMESTAMP '2026-12-29 10:06:52.587',
  TIMESTAMP '2026-12-29 06:42:49.135', TIMESTAMP '2026-12-29 10:06:52.605',
  'f664117d-7611-4764-814c-dfc63a656883');
COMMIT;
SQL
echo "Fixture created on Testing (Production snapshot values)."

echo "--- 1) backup ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-backup.sql"

echo "--- 2) precondition ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-precondition.sql"

echo "--- 3) apply ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-apply.sql"

echo "--- 4) second apply must be refused ---"
if psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-apply.sql" >/tmp/0102-apply2.log 2>&1; then
  echo "FAIL: second apply was not refused"; cat /tmp/0102-apply2.log; exit 1
fi
echo "Second apply refused as expected: $(grep -m1 'ERROR:' /tmp/0102-apply2.log | sed 's/^ERROR: *//')"

echo "--- 5) postcheck ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-postcheck.sql"

echo "--- 6) rollback ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-rollback.sql"

echo "--- 7) precondition again (proves original state restored) ---"
psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-precondition.sql"

echo "--- 8) postcheck must now be refused ---"
if psqlf -f - < "$SCRIPT_DIR/correct-0101-0102-postcheck.sql" >/tmp/0102-post-rollback.log 2>&1; then
  echo "FAIL: postcheck passed after rollback"; cat /tmp/0102-post-rollback.log; exit 1
fi
echo "Postcheck refused after rollback as expected: $(grep -m1 'ERROR:' /tmp/0102-post-rollback.log | sed 's/^ERROR: *//')"

echo "--- 9) cleanup fixture + backup schema ---"
cleanup
trap - EXIT

AFTER="$(baseline)"
LEFT="$(q "select (select count(*) from car_requests where \"requestId\" in ('4dee25cd-38bf-41ba-80d0-174e27f21cc2','e8ee23fb-7559-4b9b-887f-d09e4293ca72'))||'/'||(select count(*) from pg_namespace where nspname='car_correction_0102_backup')||'/'||(select count(*) from audit_logs where id='01010102-0000-4000-8000-010101020102')")"
echo "Testing baseline after cleanup: $AFTER"
echo "Leftovers (requests/backup_schema/audit): $LEFT"
if [ "$AFTER" != "$BEFORE" ] || [ "$LEFT" != "0/0/0" ]; then
  echo "FAIL: Testing baseline was not restored"; exit 1
fi
echo "DRY-RUN PASS: backup -> precondition -> apply -> postcheck -> rollback -> precondition PASS; guards refused duplicate apply and post-rollback postcheck."
