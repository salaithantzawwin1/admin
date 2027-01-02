#!/usr/bin/env bash
# Photo size guard — live E2E on the :8030 TESTING stack only.
#
# Creates one isolated car request + assignment, then uploads REAL PNG images
# through the real HTTP endpoint (POST /api/cars/assignments/:id/odometer,
# multipart `stage`, `km`, `file`) and checks the photo size rule end to end:
#   - 96x96   (>=10 KB file, 9,216 px)  -> refused with the new message, kept
#                                          pending photo + CAR_ODOMETER_REJECTED
#   - 962x271 (260,702 px)              -> accepted as READY, photo readable
#   - 408x248 (101,184 px)              -> accepted as BACK, photo readable
# It restores every fixture it touches (request, assignment, audits, photos,
# notifications, vehicle/driver status, document sequence) on exit.
set -euo pipefail

BASE=${BASE:-http://127.0.0.1:8030/api}
ADB="docker exec ams-test-db-1 psql -U ams -d ams -tAc"
BE=ams-test-backend-1

if [ "$(docker inspect -f '{{.State.Running}}' "$BE" 2>/dev/null || true)" != "true" ]; then
  echo "Refusing: $BE is not running"; exit 2
fi

tok() {
  local ID; ID=$($ADB "SELECT id FROM users WHERE username='$1' LIMIT 1" | tr -d '\r\n')
  [ -n "$ID" ] || { echo "No user $1"; exit 2; }
  docker exec "$BE" node -e "const jwt=require('jsonwebtoken');console.log(jwt.sign({sub:process.argv[1],username:process.argv[2]},process.env.JWT_SECRET,{expiresIn:'15m'}))" "$ID" "$1"
}
q() { $ADB "$1" | tr -d '\r\n'; }
post() { curl -s -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }

TOK_A=$(tok sysadmin)
TOK_R=$(tok head1)

R1=""; A1=""; VID=""; DID=""
SEQ_KEY=""; SEQ_COUNTER=""; VEH_BASE_STATUS=""; VEH_BASE_KM=""; DRV_BASE_STATUS=""
WORK=$(mktemp -d /tmp/odo-size-e2e.XXXXXX)

cleanup() {
  set +e
  local rid_list="" aid_list="" names=""
  [ -n "${R1:-}" ] && rid_list="'$R1'"
  [ -n "${A1:-}" ] && aid_list="'$A1'"
  if [ -n "$aid_list" ]; then
    names=$(q "SELECT coalesce(\"startOdoPhoto\",'')||' '||coalesce(\"endOdoPhoto\",'')||' '||coalesce(\"pendingOdoPhoto\",'') FROM car_assignments WHERE id='$A1'")
  fi
  if [ -n "$rid_list" ]; then
    names="$names $(q "SELECT coalesce(string_agg(coalesce(\"newValue\"->>'photoName',''),' '),'') FROM audit_logs WHERE \"recordId\"='$R1' AND action IN ('CAR_ODOMETER_REJECTED','CAR_ODOMETER_RECORDED')")"
  fi
  for n in $names; do
    case "$n" in
      *.png|*.jpg|*.webp)
        docker exec "$BE" rm -f "/app/uploads/odometer/$n" "/app/uploads/odometer/pending/$n" >/dev/null 2>&1
        ;;
    esac
  done
  if [ -n "$aid_list" ]; then
    $ADB "DELETE FROM car_driver_messages WHERE \"assignmentId\" IN ($aid_list)" >/dev/null 2>&1
    $ADB "DELETE FROM car_trip_legs WHERE \"assignmentId\" IN ($aid_list)" >/dev/null 2>&1
    $ADB "DELETE FROM car_trips WHERE \"assignmentId\" IN ($aid_list)" >/dev/null 2>&1
    $ADB "DELETE FROM car_assignments WHERE id IN ($aid_list)" >/dev/null 2>&1
  fi
  if [ -n "$rid_list" ]; then
    $ADB "DELETE FROM notification_deliveries WHERE \"notificationId\" IN (SELECT id FROM notifications WHERE \"requestId\" IN ($rid_list))" >/dev/null 2>&1
    $ADB "DELETE FROM notifications WHERE \"requestId\" IN ($rid_list)" >/dev/null 2>&1
    $ADB "DELETE FROM audit_logs WHERE \"recordId\" IN ($rid_list${aid_list:+,$aid_list})" >/dev/null 2>&1
    $ADB "DELETE FROM car_requests WHERE \"requestId\" IN ($rid_list)" >/dev/null 2>&1
    $ADB "DELETE FROM request_documents WHERE id IN ($rid_list)" >/dev/null 2>&1
  fi
  if [ -n "${VID:-}" ] && [ -n "${VEH_BASE_STATUS:-}" ]; then
    $ADB "UPDATE vehicles SET status='$VEH_BASE_STATUS', \"currentMileage\"=$VEH_BASE_KM WHERE id='$VID'" >/dev/null 2>&1
  fi
  if [ -n "${DID:-}" ] && [ -n "${DRV_BASE_STATUS:-}" ]; then
    $ADB "UPDATE drivers SET status='$DRV_BASE_STATUS' WHERE id='$DID'" >/dev/null 2>&1
  fi
  if [ -n "${SEQ_KEY:-}" ] && [ -n "${SEQ_COUNTER:-}" ]; then
    $ADB "UPDATE document_sequences SET counter=$SEQ_COUNTER WHERE key='$SEQ_KEY'" >/dev/null 2>&1
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() { echo "FAIL — $*"; exit 1; }
step() { echo "== $*"; }
ok() { echo "  ✓ $*"; }
NOTE() { echo "  note: $*"; }

# Real PNG images (random RGB pixels, zlib-compressed) at exact dimensions.
make_png() { # width height out
  python3 - "$1" "$2" "$3" <<'PY'
import os, sys, struct, zlib
w, h, out = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
raw = bytearray()
for y in range(h):
    raw.append(0)
    raw.extend(os.urandom(w * 3))
def chunk(tag, data):
    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n'
png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
png += chunk(b'IDAT', zlib.compress(bytes(raw), 1))
png += chunk(b'IEND', b'')
open(out, 'wb').write(png)
print(f'{w}x{h} png bytes={len(png)}')
PY
}

step "generate real PNG fixtures"
make_png 96 96 "$WORK/96x96.png"
make_png 962 271 "$WORK/962x271.png"
make_png 408 248 "$WORK/408x248.png"

step "baseline + isolated request/assignment fixture"
SEQ_ROW=$(q "SELECT key||'|'||counter FROM document_sequences WHERE key LIKE 'CAR-%' ORDER BY \"updatedAt\" DESC LIMIT 1")
SEQ_KEY=${SEQ_ROW%%|*}; SEQ_COUNTER=${SEQ_ROW##*|}
BASE_DOCS=$(q 'SELECT count(*) FROM request_documents')
BASE_ASSIGN=$(q 'SELECT count(*) FROM car_assignments')
echo "baseline: docs=$BASE_DOCS assignments=$BASE_ASSIGN CAR-seq=${SEQ_KEY}:${SEQ_COUNTER}"

ST=$(date -u -d '+2 day' +%Y-%m-%d)
RES=$(post "$TOK_R" /cars/requests "{\"destination\":\"E2E odo photo size\",\"startDate\":\"${ST}T04:15:00+06:30\",\"endDate\":\"${ST}T05:15:00+06:30\",\"passengers\":1,\"timeSlot\":\"CUSTOM_HOURS\"}")
R1=$(echo "$RES" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)
[ -n "$R1" ] || { echo "create failed: $RES"; fail "request create failed"; }
post "$TOK_R" "/requests/$R1/submit" '{}' >/dev/null
post "$TOK_A" "/requests/$R1/approve" '{"comment":"e2e odo photo size"}' >/dev/null
[ "$(q "SELECT status FROM request_documents WHERE id='$R1'")" = "APPROVED" ] || fail "approve failed"

VID=$(q "SELECT v.id FROM vehicles v WHERE v.status='AVAILABLE' AND NOT EXISTS (
  SELECT 1 FROM car_requests cr JOIN request_documents rd ON rd.id=cr.\"requestId\"
  WHERE cr.\"vehicleId\"=v.id AND rd.status IN ('SUBMITTED','PENDING_APPROVAL','APPROVED','IN_PROGRESS')
    AND cr.\"startDate\" < '${ST}T05:15:00+06:30' AND cr.\"endDate\" > '${ST}T04:15:00+06:30'
) ORDER BY v.\"vehicleNo\" LIMIT 1")
DID=$(q "SELECT d.id FROM drivers d WHERE d.status='AVAILABLE' AND NOT EXISTS (
  SELECT 1 FROM car_requests cr JOIN request_documents rd ON rd.id=cr.\"requestId\"
  WHERE cr.\"driverId\"=d.id AND rd.status IN ('SUBMITTED','PENDING_APPROVAL','APPROVED','IN_PROGRESS')
    AND cr.\"startDate\" < '${ST}T05:15:00+06:30' AND cr.\"endDate\" > '${ST}T04:15:00+06:30'
) ORDER BY (d.\"telegramChatId\" IS NOT NULL), d.name LIMIT 1")
[ -n "$VID" ] && [ -n "$DID" ] || fail "no free vehicle/driver"
ROW=$(q "SELECT status||'|'||\"currentMileage\" FROM vehicles WHERE id='$VID'")
VEH_BASE_STATUS=${ROW%%|*}; VEH_BASE_KM=${ROW##*|}
DRV_BASE_STATUS=$(q "SELECT status FROM drivers WHERE id='$DID'")
echo "using vehicle $VID ($VEH_BASE_STATUS, $VEH_BASE_KM km) driver $DID ($DRV_BASE_STATUS)"

RES=$(post "$TOK_A" "/cars/requests/$R1/assign" "{\"vehicleId\":\"$VID\",\"driverId\":\"$DID\"}")
A1=$(q "SELECT id FROM car_assignments WHERE \"requestId\"='$R1' LIMIT 1")
[ -n "$A1" ] || { echo "assign failed: $RES"; fail "no assignment row"; }
ok "fixture request $R1 · assignment $A1"

LAST=$(q "SELECT GREATEST(
  COALESCE((SELECT max(\"endOdoKm\") FROM car_assignments WHERE \"vehicleId\"='$VID' AND \"endOdoKm\" IS NOT NULL),0),
  COALESCE((SELECT max(\"endOdoKm\") FROM ferry_trips WHERE \"vehicleId\"='$VID' AND \"endOdoKm\" IS NOT NULL),0)
)")
KM_START=$((LAST + 5))
KM_END=$((LAST + 20))
echo "last recorded reading=$LAST -> READY $KM_START, BACK $KM_END"

upload() { # stage km file -> body in $BODY, status in $STATUS
  local OUT
  OUT=$(curl -s -w '\n%{http_code}' -X POST -H "Authorization: Bearer $TOK_A" \
    -F "stage=$1" -F "km=$2" -F "file=@$3;type=image/png" \
    "$BASE/cars/assignments/$A1/odometer")
  STATUS=$(echo "$OUT" | tail -1)
  BODY=$(echo "$OUT" | sed '$d')
}

step "96x96 photo -> refused by size guard (real HTTP upload)"
upload READY "$KM_START" "$WORK/96x96.png"
echo "  HTTP $STATUS: $BODY"
[ "$STATUS" = "400" ] || fail "96x96 expected HTTP 400, got $STATUS"
echo "$BODY" | grep -q "this one is 96×96 px" || fail "96x96 message missing actual size"
echo "$BODY" | grep -q "at least 200 px on the short edge and 80,000 total pixels" || fail "96x96 message missing rule"
ok "96x96 refused with new size message"
PEND_STATE=$(q "SELECT coalesce(\"pendingOdoStage\"::text,'')||'|'||coalesce(\"startOdoKm\"::text,'')||'|'||coalesce(\"pendingOdoPhoto\",'') FROM car_assignments WHERE id='$A1'")
# storeRejectedPhoto applies the same size guard, so a 96x96 refusal keeps NO
# pending photo (and no pending stage); the assignment has no recorded reading.
[ "$PEND_STATE" = "||" ] || fail "state after refusal wrong: expected '||', got '$PEND_STATE'"
ok "no reading recorded and no pending photo kept for the too-small upload"
GET_REJ=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOK_A" "$BASE/cars/assignments/$A1/odometer/PENDING/photo")
[ "$GET_REJ" = "404" ] || fail "pending photo route expected 404, got $GET_REJ"
ok "pending photo route returns 404 (no too-small photo kept)"
AUD=$(q "SELECT count(*) FROM audit_logs WHERE action='CAR_ODOMETER_REJECTED' AND \"recordId\"='$R1' AND \"newValue\"->>'stage'='READY' AND \"newValue\"->>'km'='$KM_START' AND \"newValue\"->>'via'='web' AND \"newValue\"->>'reason' LIKE '%96×96 px%'")
[ "$AUD" = "1" ] || fail "CAR_ODOMETER_REJECTED audit row missing/wrong ($AUD)"
ok "CAR_ODOMETER_REJECTED audit row recorded with reason and actual size"

step "962x271 photo -> accepted as READY"
upload READY "$KM_START" "$WORK/962x271.png"
echo "  HTTP $STATUS: $BODY"
case "$STATUS" in 200|201) ;; *) fail "962x271 expected 200/201, got $STATUS";; esac
echo "$BODY" | grep -q '"stage":"READY"' || fail "962x271 response stage READY missing"
PHOTO_READY=$(q "SELECT coalesce(\"startOdoPhoto\",'') FROM car_assignments WHERE id='$A1'")
[ -n "$PHOTO_READY" ] || fail "962x271 READY photo not recorded"
echo "$PHOTO_READY" | grep -qE '^[0-9a-f-]{36}\.png$' || fail "962x271 READY photo name not a uuid png: $PHOTO_READY"
[ "$(q "SELECT coalesce(\"startOdoKm\"::text,'') FROM car_assignments WHERE id='$A1'")" = "$KM_START" ] || fail "READY km not stored"
[ "$(q "SELECT count(*) FROM car_assignments WHERE id='$A1' AND \"pendingOdoPhoto\" IS NULL AND \"pendingOdoStage\" IS NULL")" = "1" ] || fail "pending not cleared after READY accepted"
ok "962x271 accepted as READY ($PHOTO_READY); pending cleared"
GET_R=$(curl -s -o "$WORK/ready.bin" -w '%{http_code}' -H "Authorization: Bearer $TOK_A" "$BASE/cars/assignments/$A1/odometer/READY/photo")
[ "$GET_R" = "200" ] || fail "READY photo route returned $GET_R"
[ -s "$WORK/ready.bin" ] || fail "READY photo download empty"
ok "READY photo readable through HTTP ($(wc -c < "$WORK/ready.bin") bytes)"

step "408x248 photo -> accepted as BACK"
upload BACK "$KM_END" "$WORK/408x248.png"
echo "  HTTP $STATUS: $BODY"
case "$STATUS" in 200|201) ;; *) fail "408x248 expected 200/201, got $STATUS";; esac
echo "$BODY" | grep -q '"stage":"BACK"' || fail "408x248 response stage BACK missing"
PHOTO_BACK=$(q "SELECT coalesce(\"endOdoPhoto\",'') FROM car_assignments WHERE id='$A1'")
[ -n "$PHOTO_BACK" ] || fail "408x248 BACK photo not recorded"
echo "$PHOTO_BACK" | grep -qE '^[0-9a-f-]{36}\.png$' || fail "408x248 BACK photo name not a uuid png: $PHOTO_BACK"
[ "$(q "SELECT coalesce(\"endOdoKm\"::text,'') FROM car_assignments WHERE id='$A1'")" = "$KM_END" ] || fail "BACK km not stored"
ok "408x248 accepted as BACK ($PHOTO_BACK)"
GET_B=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOK_A" "$BASE/cars/assignments/$A1/odometer/BACK/photo")
[ "$GET_B" = "200" ] || fail "BACK photo route returned $GET_B"
ok "BACK photo readable through HTTP (200)"

MIME=$(curl -s -o /dev/null -w '%{content_type}' -H "Authorization: Bearer $TOK_A" "$BASE/cars/assignments/$A1/odometer/READY/photo")
echo "$MIME" | grep -qi 'image/png' || fail "READY photo content-type is $MIME"
ok "READY photo content-type is $MIME"

echo
echo "PASS — photo size guard verified live on Testing :8030 (962x271 & 408x248 accepted, 96x96 refused)"
