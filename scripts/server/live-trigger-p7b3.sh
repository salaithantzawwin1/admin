#!/usr/bin/env bash
# Live trigger of Phase 7 b3 notification events on the :8030 testing stack.
# Creates isolated fixtures in the TESTING DB, triggers the real API/service,
# verifies in-app bell rows + Telegram mirror logs, then removes every fixture.
# Read-only assumption: no existing data is modified; production :80 untouched.
set -u
BASE="http://127.0.0.1:3011/api"
SYS='07922632-b298-43b8-bddb-9ecde1a0a6d0'
ADMIN1='d4e78a1b-9eab-44d7-8666-e305f61e27d8'
# fixture ids
R_WR='7b300001-0000-4000-8000-000000000001'
R_TC='7b300002-0000-4000-8000-000000000002'
R_HO='7b300003-0000-4000-8000-000000000003'
R_OD='7b300004-0000-4000-8000-000000000004'
CR_WR='7b300001-0000-4000-8000-000000000101'
CR_TC='7b300002-0000-4000-8000-000000000102'
CR_HO='7b300003-0000-4000-8000-000000000103'
CR_OD='7b300004-0000-4000-8000-000000000104'
A_WR='7b300001-0000-4000-8000-000000000201'
A_HO='7b300003-0000-4000-8000-000000000203'
A_OD='7b300004-0000-4000-8000-000000000204'
T_WR='7b300001-0000-4000-8000-000000000301'
T_HO='7b300003-0000-4000-8000-000000000303'
T_OD='7b300004-0000-4000-8000-000000000304'
L_WR='7b300001-0000-4000-8000-000000000401'
L_HO='7b300003-0000-4000-8000-000000000403'
L_OD='7b300004-0000-4000-8000-000000000404'
V_WR='7b300005-0000-4000-8000-000000000005'
V_HO='7b300006-0000-4000-8000-000000000006'
V_OD='7b300007-0000-4000-8000-000000000007'
D_WR='7b300011-0000-4000-8000-000000000011'
D_HO1='7b300012-0000-4000-8000-000000000012'
D_HO2='7b300013-0000-4000-8000-000000000013'
D_OD='7b300014-0000-4000-8000-000000000014'
ALL_R="$R_WR','$R_TC','$R_HO','$R_OD"
ALL_IDS="$ALL_R','$CR_WR','$CR_TC','$CR_HO','$CR_OD','$A_WR','$A_HO','$A_OD','$T_WR','$T_HO','$T_OD','$L_WR','$L_HO','$L_OD','$V_WR','$V_HO','$V_OD','$D_WR','$D_HO1','$D_HO2','$D_OD"

psqlq() { docker exec -i ams-test-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -tA "$@"; }

cleanup() {
  psqlq -c "DELETE FROM notification_deliveries WHERE \"notificationId\" IN (SELECT id FROM notifications WHERE \"requestId\" IN ('$ALL_R'));" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM notifications WHERE \"requestId\" IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM audit_logs WHERE \"recordId\" IN ('$ALL_IDS');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM car_driver_messages WHERE \"assignmentId\" IN ('$A_WR','$A_HO','$A_OD');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM trip_change_logs WHERE \"requestId\" IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM car_trips WHERE id IN ('$T_WR','$T_HO','$T_OD');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM car_trip_legs WHERE \"requestId\" IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM car_assignments WHERE \"requestId\" IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM car_requests WHERE \"requestId\" IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM request_documents WHERE id IN ('$ALL_R');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM vehicles WHERE id IN ('$V_WR','$V_HO','$V_OD');" >/dev/null 2>&1 || true
  psqlq -c "DELETE FROM drivers WHERE id IN ('$D_WR','$D_HO1','$D_HO2','$D_OD');" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== 0. pre-clean any leftover fixtures =="
cleanup

echo "== 1. create isolated fixtures =="
psqlq <<SQL
INSERT INTO vehicles (id,"vehicleNo","brandModel",status,"updatedAt") VALUES
 ('$V_WR','P7B3-TST1','Test Van','IN_USE',now()),
 ('$V_HO','P7B3-TST2','Test Van 2','IN_USE',now()),
 ('$V_OD','P7B3-TST3','Test Van 3','IN_USE',now());
INSERT INTO drivers (id,name,status,"updatedAt") VALUES
 ('$D_WR','P7B3 Driver WR','ON_TRIP',now()),
 ('$D_HO1','P7B3 Driver HO Old','ON_TRIP',now()),
 ('$D_HO2','P7B3 Driver HO New','AVAILABLE',now()),
 ('$D_OD','P7B3 Driver OD','ON_TRIP',now());
INSERT INTO request_documents (id,"docNumber",title,"docType",status,"requesterId","updatedAt") VALUES
 ('$R_WR','CAR-P7B3-WR','P7B3 waiting replacement','CAR_REQUEST','IN_PROGRESS','$SYS',now()),
 ('$R_TC','CAR-P7B3-TC','Car to P7B3 Old Destination','CAR_REQUEST','IN_PROGRESS','$SYS',now()),
 ('$R_HO','CAR-P7B3-HO','P7B3 waiting handover','CAR_REQUEST','IN_PROGRESS','$SYS',now()),
 ('$R_OD','CAR-P7B3-OD','P7B3 requester overdue','CAR_REQUEST','IN_PROGRESS','$SYS',now());
INSERT INTO car_requests (id,"requestId",destination,"startDate","endDate","pickupLocation",status,"vehicleId","driverId","updatedAt") VALUES
 ('$CR_WR','$R_WR','P7B3 Site',now()-interval '2 hours',now()+interval '2 hours','Office','IN_PROGRESS','$V_WR','$D_WR',now()),
 ('$CR_TC','$R_TC','P7B3 Old Destination',now()-interval '1 hour',now()+interval '1 hour','Office','IN_PROGRESS',NULL,NULL,now()),
 ('$CR_HO','$R_HO','P7B3 Site',now()-interval '2 hours',now()+interval '2 hours','Office','IN_PROGRESS','$V_HO','$D_HO1',now()),
 ('$CR_OD','$R_OD','P7B3 Site',now()-interval '3 hours',now()-interval '30 minutes','Office','IN_PROGRESS','$V_OD','$D_OD',now());
INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","driverNotedAt","driverArrivedAt","departedAt","startOdoKm","startOdoAt") VALUES
 ('$A_WR','$R_WR','$CR_WR','$V_WR','$D_WR','$SYS',now()-interval '90 minutes',now()-interval '80 minutes',now()-interval '70 minutes',now()-interval '60 minutes',1000,now()-interval '70 minutes'),
 ('$A_HO','$R_HO','$CR_HO','$V_HO','$D_HO1','$SYS',now()-interval '90 minutes',now()-interval '80 minutes',now()-interval '70 minutes',now()-interval '60 minutes',2000,now()-interval '70 minutes'),
 ('$A_OD','$R_OD','$CR_OD','$V_OD','$D_OD','$SYS',now()-interval '170 minutes',now()-interval '160 minutes',now()-interval '150 minutes',now()-interval '140 minutes',3000,now()-interval '150 minutes');
INSERT INTO car_trip_legs (id,"requestId","carRequestId","assignmentId",seq,status,"vehicleId","driverId","assignedById","assignedAt","driverNotedAt","driverArrivedAt","departedAt","startOdoKm","startOdoAt","updatedAt") VALUES
 ('$L_WR','$R_WR','$CR_WR','$A_WR',1,'DEPARTED','$V_WR','$D_WR','$SYS',now()-interval '90 minutes',now()-interval '80 minutes',now()-interval '70 minutes',now()-interval '60 minutes',1000,now()-interval '70 minutes',now()),
 ('$L_HO','$R_HO','$CR_HO','$A_HO',1,'DEPARTED','$V_HO','$D_HO1','$SYS',now()-interval '90 minutes',now()-interval '80 minutes',now()-interval '70 minutes',now()-interval '60 minutes',2000,now()-interval '70 minutes',now()),
 ('$L_OD','$R_OD','$CR_OD','$A_OD',1,'DEPARTED','$V_OD','$D_OD','$SYS',now()-interval '170 minutes',now()-interval '160 minutes',now()-interval '150 minutes',now()-interval '140 minutes',3000,now()-interval '150 minutes',now());
INSERT INTO car_trips (id,"assignmentId","legId",status,"startMileage","startedAt","updatedAt") VALUES
 ('$T_WR','$A_WR','$L_WR','STARTED',1000,now()-interval '60 minutes',now()),
 ('$T_HO','$A_HO','$L_HO','STARTED',2000,now()-interval '60 minutes',now()),
 ('$T_OD','$A_OD','$L_OD','STARTED',3000,now()-interval '140 minutes',now());
UPDATE car_assignments SET "activeLegId"='$L_WR' WHERE id='$A_WR';
UPDATE car_assignments SET "activeLegId"='$L_HO' WHERE id='$A_HO';
UPDATE car_assignments SET "activeLegId"='$L_OD' WHERE id='$A_OD';
SQL
echo "fixtures: $(psqlq -c "SELECT count(*) FROM request_documents WHERE id IN ('$ALL_R')") request(s)"

TOK=$(docker exec ams-test-backend-1 node -e "const jwt=require('jsonwebtoken'); console.log(jwt.sign({sub:process.argv[1],username:'sysadmin'}, process.env.JWT_SECRET,{expiresIn:'10m'}))" "$SYS")
TOK_A1=$(docker exec ams-test-backend-1 node -e "const jwt=require('jsonwebtoken'); console.log(jwt.sign({sub:process.argv[1],username:'admin1'}, process.env.JWT_SECRET,{expiresIn:'10m'}))" "$ADMIN1")
SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)

call() { # method path body
  local method="$1" path="$2" body="$3" out="/tmp/p7b3-$RANDOM.json" code
  code=$(curl -s -o "$out" -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' -d "$body" "$BASE$path")
  if [ "$code" -lt 200 ] || [ "$code" -ge 300 ]; then echo "FAIL — $method $path -> $code $(head -c 300 "$out")"; return 1; fi
  echo "PASS — $method $path -> $code"
}

fail=0
echo "== 2. trigger live events via :3011 API =="
call POST "/cars/requests/$R_WR/report-issue" '{"reason":"P7B3 live waiting replacement","location":"Test Location"}' || fail=1
call PATCH "/cars/requests/$R_TC/admin-edit" '{"destination":"P7B3 New Destination"}' || fail=1
call POST "/cars/requests/$R_HO/reassign" "{\"vehicleId\":\"$V_HO\",\"driverId\":\"$D_HO2\",\"reason\":\"P7B3 live waiting handover\"}" || fail=1

echo "== 3. trigger requester-overdue cadence with live deployed TripRemindersService against live DB =="
docker exec ams-test-backend-1 node -e '
const { PrismaClient } = require("@prisma/client");
const { TripRemindersService } = require("/app/dist/cars/trip-reminders.service.js");
const { DEFAULT_DRIVER_TEMPLATES } = require("/app/dist/settings/driver-templates.js");
(async () => {
  const prisma = new PrismaClient();
  await prisma.$connect();
  const telegram = {
    driverTemplates: async () => DEFAULT_DRIVER_TEMPLATES,
    sendRequesterOverdueCard: async () => true,
    sendDriverReminder: async () => true,
    mirrorToUser: async () => undefined,
  };
  const svc = new TripRemindersService(
    prisma,
    { notifyMany: async () => {}, notify: async () => ({}) },
    telegram,
    { usersWithPermissions: async () => [] },
  );
  await svc.escalateOverdueRunning();
  await prisma.$disconnect();
  console.log("OVERDUE_TRIGGER_DONE");
})().catch((e) => { console.error(e); process.exit(1); });
' | grep -q OVERDUE_TRIGGER_DONE && echo "PASS — escalateOverdueRunning ran on live DB" || { echo "FAIL — overdue trigger"; fail=1; }
sleep 2

echo "== 4. bell rows in live DB =="
psqlq -F '|' -c "SELECT r.\"docNumber\", n.type, n.\"userId\", COALESCE(n.\"dedupeKey\",'') FROM notifications n JOIN request_documents r ON r.id::text=n.\"requestId\" WHERE n.\"requestId\" IN ('$ALL_R') ORDER BY r.\"docNumber\", n.type, n.\"userId\"" > /tmp/p7b3-rows.txt
cat /tmp/p7b3-rows.txt
python3 - "$SYS" "$ADMIN1" <<'PY' || fail=1
import sys
sysid, admin1 = sys.argv[1], sys.argv[2]
rows = [l.strip().split('|') for l in open('/tmp/p7b3-rows.txt', encoding='utf-8') if l.strip()]
def has(doc, typ, uid):
    return any(r[0] == doc and r[1] == typ and r[2] == uid for r in rows)
checks = [
    ('WR requester bell', has('CAR-P7B3-WR', 'CAR_WAITING_REPLACEMENT', sysid)),
    ('WR admin bell', has('CAR-P7B3-WR', 'CAR_WAITING_REPLACEMENT', admin1)),
    ('TC requester bell', has('CAR-P7B3-TC', 'CAR_TRIP_CHANGED', sysid)),
    ('HO requester CAR_ASSIGNED bell', has('CAR-P7B3-HO', 'CAR_ASSIGNED', sysid)),
    ('HO admin waiting-handover bell', has('CAR-P7B3-HO', 'CAR_WAITING_HANDOVER', admin1)),
    ('OD requester overdue bell', has('CAR-P7B3-OD', 'CAR_REQUESTER_OVERDUE', sysid)),
]
ok = True
for name, res in checks:
    print(('PASS' if res else 'FAIL') + ' — ' + name)
    ok = ok and res
def count(doc, typ):
    return sum(1 for r in rows if r[0] == doc and r[1] == typ)
dup = [
    ('WR no duplicate', count('CAR-P7B3-WR', 'CAR_WAITING_REPLACEMENT') == 2),
    ('WR no old CAR_ISSUE_REPORTED', count('CAR-P7B3-WR', 'CAR_ISSUE_REPORTED') == 0),
    ('TC single notice', count('CAR-P7B3-TC', 'CAR_TRIP_CHANGED') == 1),
    ('TC no old CAR_ADMIN_EDITED', count('CAR-P7B3-TC', 'CAR_ADMIN_EDITED') == 0),
    ('HO single waiting-handover bell', count('CAR-P7B3-HO', 'CAR_WAITING_HANDOVER') == 1),
    ('HO no duplicate to requester', not any(r[0] == 'CAR-P7B3-HO' and r[1] == 'CAR_WAITING_HANDOVER' and r[2] == sysid for r in rows)),
    ('OD single overdue bell', count('CAR-P7B3-OD', 'CAR_REQUESTER_OVERDUE') == 1),
    ('OD no WINDOW_ENDING duplicate', count('CAR-P7B3-OD', 'WINDOW_ENDING') == 0),
    ('OD dedupe key set', any(r[0] == 'CAR-P7B3-OD' and r[1] == 'CAR_REQUESTER_OVERDUE' and r[3].startswith('REQUESTER_OVERDUE:') for r in rows)),
]
for name, res in dup:
    print(('PASS' if res else 'FAIL') + ' — ' + name)
    ok = ok and res
if not ok: sys.exit(1)
PY

echo "== 5. bell API (GET /notifications) =="
curl -s -H "Authorization: Bearer $TOK" "$BASE/notifications?page=1&pageSize=20" > /tmp/p7b3-bell-sys.json
curl -s -H "Authorization: Bearer $TOK_A1" "$BASE/notifications?page=1&pageSize=20" > /tmp/p7b3-bell-a1.json
python3 - <<'PY' || fail=1
import json
ids = {'CAR-P7B3-WR','CAR-P7B3-TC','CAR-P7B3-HO','CAR-P7B3-OD'}
docs = {
 '7b300001-0000-4000-8000-000000000001':'CAR-P7B3-WR',
 '7b300002-0000-4000-8000-000000000002':'CAR-P7B3-TC',
 '7b300003-0000-4000-8000-000000000003':'CAR-P7B3-HO',
 '7b300004-0000-4000-8000-000000000004':'CAR-P7B3-OD',
}
def items(path):
    d = json.load(open(path, encoding='utf-8'))
    return d.get('items', [])
sys_items = items('/tmp/p7b3-bell-sys.json')
a1_items = items('/tmp/p7b3-bell-a1.json')
def has(items, doc, typ):
    return any(docs.get(i.get('requestId')) == doc and i.get('type') == typ for i in items)
checks = [
    ('bell API sysadmin shows CAR_WAITING_REPLACEMENT (WR)', has(sys_items, 'CAR-P7B3-WR', 'CAR_WAITING_REPLACEMENT')),
    ('bell API sysadmin shows CAR_TRIP_CHANGED (TC)', has(sys_items, 'CAR-P7B3-TC', 'CAR_TRIP_CHANGED')),
    ('bell API sysadmin shows CAR_REQUESTER_OVERDUE (OD)', has(sys_items, 'CAR-P7B3-OD', 'CAR_REQUESTER_OVERDUE')),
    ('bell API sysadmin shows CAR_ASSIGNED (HO)', has(sys_items, 'CAR-P7B3-HO', 'CAR_ASSIGNED')),
    ('bell API admin1 shows CAR_WAITING_REPLACEMENT (WR)', has(a1_items, 'CAR-P7B3-WR', 'CAR_WAITING_REPLACEMENT')),
    ('bell API admin1 shows CAR_WAITING_HANDOVER (HO)', has(a1_items, 'CAR-P7B3-HO', 'CAR_WAITING_HANDOVER')),
]
ok = True
for name, res in checks:
    print(('PASS' if res else 'FAIL') + ' — ' + name)
    ok = ok and res
if not ok: raise SystemExit(1)
PY

echo "== 6. Telegram mirror calls in live backend log (no-chat skips, no real sends) =="
docker logs --since "$SINCE" ams-test-backend-1 > /tmp/p7b3-backend.log 2>&1
python3 - "$SYS" "$ADMIN1" <<'PY' || fail=1
import sys
sysid, admin1 = sys.argv[1], sys.argv[2]
lines = open('/tmp/p7b3-backend.log', encoding='utf-8', errors='replace').read().splitlines()
mirror = [l for l in lines if 'telegram mirror ' in l]
def count(typ, uid=None):
    n = 0
    for l in mirror:
        if f'type={typ}' in l and (uid is None or f'user={uid}' in l) and 'reason=no-chat' in l:
            n += 1
    return n
checks = [
    ('mirror CAR_WAITING_REPLACEMENT to requester (1)', count('CAR_WAITING_REPLACEMENT', sysid) == 1),
    ('mirror CAR_WAITING_REPLACEMENT to admin1 (1)', count('CAR_WAITING_REPLACEMENT', admin1) == 1),
    ('mirror CAR_TRIP_CHANGED to requester (1)', count('CAR_TRIP_CHANGED', sysid) == 1),
    ('mirror CAR_WAITING_HANDOVER to admin1 (1)', count('CAR_WAITING_HANDOVER', admin1) == 1),
    ('no duplicate CAR_WAITING_HANDOVER mirror', count('CAR_WAITING_HANDOVER') == 1),
    ('no mirrorToUser duplicate for requester overdue (rich card path owns it)', count('CAR_REQUESTER_OVERDUE') == 0),
]
ok = True
for name, res in checks:
    print(('PASS' if res else 'FAIL') + ' — ' + name)
    ok = ok and res
for l in mirror:
    if any(t in l for t in ('CAR_WAITING_REPLACEMENT','CAR_TRIP_CHANGED','CAR_WAITING_HANDOVER','CAR_REQUESTER_OVERDUE')):
        print('LOG — ' + l[:240])
if not ok: raise SystemExit(1)
PY

echo "== 7. cleanup fixtures =="
cleanup
left=$(psqlq -c "SELECT count(*) FROM request_documents WHERE id IN ('$ALL_R')")
nleft=$(psqlq -c "SELECT count(*) FROM notifications WHERE \"requestId\" IN ('$ALL_R')")
vleft=$(psqlq -c "SELECT count(*) FROM vehicles WHERE id IN ('$V_WR','$V_HO','$V_OD')")
dleft=$(psqlq -c "SELECT count(*) FROM drivers WHERE id IN ('$D_WR','$D_HO1','$D_HO2','$D_OD')")
if [ "$left" = "0" ] && [ "$nleft" = "0" ] && [ "$vleft" = "0" ] && [ "$dleft" = "0" ]; then
  echo "PASS — fixtures removed (requests=$left notifications=$nleft vehicles=$vleft drivers=$dleft)"
else
  echo "FAIL — leftover: requests=$left notifications=$nleft vehicles=$vleft drivers=$dleft"; fail=1
fi
prod_health=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:80/)
prod_start=$(docker inspect --format '{{.State.StartedAt}}' ams-backend-1)
[ "$prod_health" = "200" ] && echo "PASS — production :80 health 200" || { echo "FAIL — production health $prod_health"; fail=1; }
[ "$prod_start" = "2026-12-24T10:46:39.599585507Z" ] && echo "PASS — production StartedAt unchanged" || { echo "FAIL — production StartedAt $prod_start"; fail=1; }
[ $fail -eq 0 ] && echo "RESULT: PASS" || { echo "RESULT: FAIL"; exit 1; }
