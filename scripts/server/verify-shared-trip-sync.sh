#!/usr/bin/env bash
# Plan §24 live verification on the :8030 TESTING stack only.
# Creates two isolated car requests, joins them as a shared trip (legacy
# share=true), walks Noted -> Ready -> Depart, then checks:
#   - joiner inherits the partner's Noted stamp
#   - one Noted/Ready/Depart tap stamps BOTH members + both legs
#   - admin/driver ETA propagates to BOTH members and notifies the partner
#   - requester ETA propagates to BOTH members, audits the group, notifies partner
# Cleans every fixture (requests cascade, notifications, audit, sequence,
# vehicle/driver status) and restores the baseline on exit.
set -euo pipefail

BASE=http://127.0.0.1:3011/api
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
post() { # tok path json
  curl -s -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d "$3" "$BASE$2"
}

TOK_A=$(tok sysadmin)
TOK_R1=$(tok head1)
TOK_R2=$(tok manager1)

R1=""; R2=""; A1=""; A2=""; VID=""; DID=""
SEQ_KEY=""; SEQ_COUNTER=""; VEH_BASE_STATUS=""; VEH_BASE_KM=""; DRV_BASE_STATUS=""

cleanup() {
  local ids="" aid=""
  [ -n "${R1:-}" ] && ids="'$R1'"
  [ -n "${R2:-}" ] && ids="${ids:+$ids,}'$R2'"
  aid=""
  [ -n "${A1:-}" ] && aid="'$A1'"
  [ -n "${A2:-}" ] && aid="${aid:+$aid,}'$A2'"
  if [ -n "$ids" ]; then
    if [ -n "$aid" ]; then
      $ADB "DELETE FROM car_driver_messages WHERE \"assignmentId\" IN ($aid)" >/dev/null 2>&1 || true
    fi
    $ADB "DELETE FROM notification_deliveries WHERE \"notificationId\" IN (SELECT id FROM notifications WHERE \"requestId\" IN ($ids))" >/dev/null 2>&1 || true
    $ADB "DELETE FROM notifications WHERE \"requestId\" IN ($ids)" >/dev/null 2>&1 || true
    $ADB "DELETE FROM audit_logs WHERE \"recordId\" IN ($ids${aid:+,$aid})" >/dev/null 2>&1 || true
    $ADB "DELETE FROM request_documents WHERE id IN ($ids)" >/dev/null 2>&1 || true
  fi
  if [ -n "${VID:-}" ] && [ -n "${VEH_BASE_STATUS:-}" ]; then
    $ADB "UPDATE vehicles SET status='$VEH_BASE_STATUS', \"currentMileage\"=$VEH_BASE_KM WHERE id='$VID'" >/dev/null 2>&1 || true
  fi
  if [ -n "${DID:-}" ] && [ -n "${DRV_BASE_STATUS:-}" ]; then
    $ADB "UPDATE drivers SET status='$DRV_BASE_STATUS' WHERE id='$DID'" >/dev/null 2>&1 || true
  fi
  if [ -n "${SEQ_KEY:-}" ] && [ -n "${SEQ_COUNTER:-}" ]; then
    $ADB "UPDATE document_sequences SET counter=$SEQ_COUNTER WHERE key='$SEQ_KEY'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

fail() { echo "FAIL — $*"; exit 1; }
step() { echo "== $*"; }

SEQ_ROW=$(q "SELECT key||'|'||counter FROM document_sequences WHERE key LIKE 'CAR-%' ORDER BY \"updatedAt\" DESC LIMIT 1")
SEQ_KEY=${SEQ_ROW%%|*}; SEQ_COUNTER=${SEQ_ROW##*|}
BASE_DOCS=$(q 'SELECT count(*) FROM request_documents')
BASE_ASSIGN=$(q 'SELECT count(*) FROM car_assignments')
echo "baseline: docs=$BASE_DOCS assignments=$BASE_ASSIGN CAR-seq=${SEQ_KEY}:${SEQ_COUNTER}"

ST=$(date -u -d '+2 day' +%Y-%m-%d)

mkreq() { # tok dest start end → id
  local RES RID
  RES=$(post "$1" /cars/requests "{\"destination\":\"$2\",\"startDate\":\"$3\",\"endDate\":\"$4\",\"passengers\":1,\"timeSlot\":\"CUSTOM_HOURS\"}")
  RID=$(echo "$RES" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)
  [ -n "$RID" ] || { echo "create failed: $RES"; exit 1; }
  post "$1" "/requests/$RID/submit" '{}' >/dev/null
  post "$TOK_A" "/requests/$RID/approve" '{"comment":"e2e §24"}' >/dev/null
  local S; S=$(q "SELECT status FROM request_documents WHERE id='$RID'")
  [ "$S" = "APPROVED" ] || { echo "approve failed for $RID ($S)"; exit 1; }
  echo "$RID"
}

step "create + approve two overlapping requests (head1, manager1)"
R1=$(mkreq "$TOK_R1" "E2E §24 sync A" "${ST}T04:15:00+06:30" "${ST}T05:15:00+06:30")
R2=$(mkreq "$TOK_R2" "E2E §24 sync B" "${ST}T04:45:00+06:30" "${ST}T05:45:00+06:30")
DOC1=$(q "SELECT \"docNumber\" FROM request_documents WHERE id='$R1'")
DOC2=$(q "SELECT \"docNumber\" FROM request_documents WHERE id='$R2'")
echo "created $DOC1 ($R1) and $DOC2 ($R2)"

step "pick a free vehicle + driver (overlap-free for the fixture window)"
VID=$(q "SELECT v.id FROM vehicles v WHERE v.status='AVAILABLE' AND NOT EXISTS (
  SELECT 1 FROM car_requests cr JOIN request_documents rd ON rd.id=cr.\"requestId\"
  WHERE cr.\"vehicleId\"=v.id AND rd.status IN ('SUBMITTED','PENDING_APPROVAL','APPROVED','IN_PROGRESS')
    AND cr.\"startDate\" < '${ST}T05:45:00+06:30' AND cr.\"endDate\" > '${ST}T04:15:00+06:30'
) ORDER BY v.\"vehicleNo\" LIMIT 1")
DID=$(q "SELECT d.id FROM drivers d WHERE d.status='AVAILABLE' AND NOT EXISTS (
  SELECT 1 FROM car_requests cr JOIN request_documents rd ON rd.id=cr.\"requestId\"
  WHERE cr.\"driverId\"=d.id AND rd.status IN ('SUBMITTED','PENDING_APPROVAL','APPROVED','IN_PROGRESS')
    AND cr.\"startDate\" < '${ST}T05:45:00+06:30' AND cr.\"endDate\" > '${ST}T04:15:00+06:30'
) ORDER BY (d.\"telegramChatId\" IS NOT NULL), d.name LIMIT 1")
[ -n "$VID" ] && [ -n "$DID" ] || fail "no free vehicle/driver"
ROW=$(q "SELECT status||'|'||\"currentMileage\" FROM vehicles WHERE id='$VID'")
VEH_BASE_STATUS=${ROW%%|*}; VEH_BASE_KM=${ROW##*|}
DRV_BASE_STATUS=$(q "SELECT status FROM drivers WHERE id='$DID'")
echo "using vehicle $VID ($VEH_BASE_STATUS, $VEH_BASE_KM km) driver $DID ($DRV_BASE_STATUS)"

step "assign A, record Noted on A, then legacy share=true join B (must inherit Noted stamp)"
RES=$(post "$TOK_A" "/cars/requests/$R1/assign" "{\"vehicleId\":\"$VID\",\"driverId\":\"$DID\"}")
[ "$(q "SELECT status FROM request_documents WHERE id='$R1'")" = "IN_PROGRESS" ] || { echo "assign A failed: $RES"; fail "A not IN_PROGRESS"; }
A1=$(q "SELECT id FROM car_assignments WHERE \"requestId\"='$R1' LIMIT 1")
[ -n "$A1" ] || fail "no assignment row A"
RES=$(post "$TOK_A" /cars/assignments/simulate-ack "{\"assignmentId\":\"$A1\",\"action\":\"noted\"}")
NOTED1=$(q "SELECT \"driverNotedAt\" FROM car_assignments WHERE id='$A1'")
[ -n "$NOTED1" ] || { echo "noted failed: $RES"; fail "A Noted not stamped"; }
echo "A Noted at $NOTED1"

RES=$(post "$TOK_A" "/cars/requests/$R2/assign" "{\"vehicleId\":\"$VID\",\"driverId\":\"$DID\",\"share\":true}")
[ "$(q "SELECT status FROM request_documents WHERE id='$R2'")" = "IN_PROGRESS" ] || { echo "share assign B failed: $RES"; fail "B not IN_PROGRESS"; }
A2=$(q "SELECT id FROM car_assignments WHERE \"requestId\"='$R2' LIMIT 1")
[ -n "$A2" ] || fail "no assignment row B"
G1=$(q "SELECT \"sharedTripId\" FROM car_requests WHERE \"requestId\"='$R1'")
G2=$(q "SELECT \"sharedTripId\" FROM car_requests WHERE \"requestId\"='$R2'")
[ -n "$G1" ] && [ "$G1" = "$G2" ] || fail "sharedTripId mismatch: '$G1' vs '$G2'"
NOTED2=$(q "SELECT \"driverNotedAt\" FROM car_assignments WHERE id='$A2'")
[ "$NOTED2" = "$NOTED1" ] || fail "joiner did not inherit Noted stamp: '$NOTED2' vs '$NOTED1'"
echo "✓ group $G1; joiner inherited Noted at $NOTED2"
LEGS=$(q "SELECT count(*) FROM car_trip_legs WHERE \"assignmentId\" IN ('$A1','$A2')")
if [ "$LEGS" -gt 0 ]; then
  LS1=$(q "SELECT status FROM car_trip_legs WHERE \"assignmentId\"='$A1' ORDER BY \"createdAt\" DESC LIMIT 1")
  LS2=$(q "SELECT status FROM car_trip_legs WHERE \"assignmentId\"='$A2' ORDER BY \"createdAt\" DESC LIMIT 1")
  echo "legs after join: A=$LS1 B=$LS2 (count=$LEGS)"
fi

step "Ready on A -> both members stamped; then start trip on A; Depart on A -> both stamped, both legs DEPARTED"
RES=$(post "$TOK_A" /cars/assignments/simulate-ack "{\"assignmentId\":\"$A1\",\"action\":\"arrived\",\"override\":true}")
READY1=$(q "SELECT \"driverArrivedAt\" FROM car_assignments WHERE id='$A1'")
READY2=$(q "SELECT \"driverArrivedAt\" FROM car_assignments WHERE id='$A2'")
[ -n "$READY1" ] && [ "$READY1" = "$READY2" ] || { echo "ready failed: $RES"; fail "Ready not synced: A='$READY1' B='$READY2'"; }
echo "✓ Ready synced at $READY1"

RES=$(post "$TOK_A" "/cars/requests/$R1/trip/start" "{\"startMileage\":$VEH_BASE_KM}")
TRIP1=$(q "SELECT status FROM car_trips WHERE \"assignmentId\"='$A1' LIMIT 1")
if [ "$TRIP1" != "STARTED" ]; then
  echo "trip/start response: $RES"
  # fallback: capture READY odometer with the fixture km (creates car_trips STARTED)
  RES2=$(curl -s -X POST -H "Authorization: Bearer $TOK_A" -F "stage=READY" -F "km=$((VEH_BASE_KM + 1))" "$BASE/cars/assignments/$A1/odometer")
  TRIP1=$(q "SELECT status FROM car_trips WHERE \"assignmentId\"='$A1' LIMIT 1")
  if [ "$TRIP1" != "STARTED" ]; then echo "odometer response: $RES2"; fail "could not start trip (§24 requester ETA needs STARTED)"; fi
fi
echo "✓ trip A STARTED"

RES=$(post "$TOK_A" /cars/assignments/simulate-ack "{\"assignmentId\":\"$A1\",\"action\":\"depart\"}")
DEP1=$(q "SELECT \"departedAt\" FROM car_assignments WHERE id='$A1'")
DEP2=$(q "SELECT \"departedAt\" FROM car_assignments WHERE id='$A2'")
[ -n "$DEP1" ] && [ "$DEP1" = "$DEP2" ] || { echo "depart failed: $RES"; fail "Depart not synced: A='$DEP1' B='$DEP2'"; }
echo "✓ Depart synced at $DEP1"
if [ "$LEGS" -gt 0 ]; then
  LS1=$(q "SELECT status FROM car_trip_legs WHERE \"assignmentId\"='$A1' ORDER BY \"createdAt\" DESC LIMIT 1")
  LS2=$(q "SELECT status FROM car_trip_legs WHERE \"assignmentId\"='$A2' ORDER BY \"createdAt\" DESC LIMIT 1")
  [ "$LS1" = "DEPARTED" ] && [ "$LS2" = "DEPARTED" ] || fail "leg status not synced: A=$LS1 B=$LS2"
  echo "✓ both legs DEPARTED"
fi

step "admin ETA on A -> same ETA on B, partner requester notified, audit records group"
RES=$(post "$TOK_A" "/cars/requests/$R1/eta" '{"minutes":30}')
ETA_A=$(q "SELECT \"estimatedReturnAt\" FROM car_assignments WHERE id='$A1'")
ETA_B=$(q "SELECT \"estimatedReturnAt\" FROM car_assignments WHERE id='$A2'")
[ -n "$ETA_A" ] && [ "$ETA_A" = "$ETA_B" ] || { echo "admin eta failed: $RES"; fail "admin ETA not synced: A='$ETA_A' B='$ETA_B'"; }
[ "$(q "SELECT count(*) FROM notifications WHERE \"requestId\"='$R2' AND type::text='CAR_ETA_SET' AND title LIKE '%$DOC2%'")" -ge 1 ] || fail "partner requester not notified on admin ETA"
AUD_G=$(q "SELECT coalesce(\"newValue\"->>'sharedTripId','') FROM audit_logs WHERE action='CAR_ETA_SET' AND \"recordId\"='$R1' ORDER BY \"createdAt\" DESC LIMIT 1")
AUD_T=$(q "SELECT coalesce((\"newValue\"->'appliedToRequests')::text,'') FROM audit_logs WHERE action='CAR_ETA_SET' AND \"recordId\"='$R1' ORDER BY \"createdAt\" DESC LIMIT 1")
[ "$AUD_G" = "$G1" ] || fail "admin ETA audit missing sharedTripId: '$AUD_G'"
echo "$AUD_T" | grep -q "$DOC2" || fail "admin ETA audit missing appliedToRequests doc B: $AUD_T"
echo "✓ admin ETA $ETA_A synced; partner notified; audit group $AUD_G"

step "requester ETA on A (+30m) -> same ETA on B, partner requester notified, audit records group"
RES=$(post "$TOK_R1" "/cars/requests/$R1/requester-eta" '{"minutes":30}')
ETA_A2=$(q "SELECT \"estimatedReturnAt\" FROM car_assignments WHERE id='$A1'")
ETA_B2=$(q "SELECT \"estimatedReturnAt\" FROM car_assignments WHERE id='$A2'")
[ -n "$ETA_A2" ] && [ "$ETA_A2" = "$ETA_B2" ] || { echo "requester eta failed: $RES"; fail "requester ETA not synced: A='$ETA_A2' B='$ETA_B2'"; }
[ "$ETA_A2" != "$ETA_A" ] || { echo "requester eta response: $RES"; fail "requester ETA did not move forward"; }
[ "$(q "SELECT count(*) FROM notifications WHERE \"requestId\"='$R2' AND type::text='CAR_ETA_SET' AND title LIKE '%$DOC2%'")" -ge 1 ] || fail "partner requester not notified on requester ETA"
AUD_G=$(q "SELECT coalesce(\"newValue\"->>'sharedTripId','') FROM audit_logs WHERE action='CAR_REQUESTER_ETA_SET' AND \"recordId\"='$R1' ORDER BY \"createdAt\" DESC LIMIT 1")
AUD_T=$(q "SELECT coalesce((\"newValue\"->'appliedToRequests')::text,'') FROM audit_logs WHERE action='CAR_REQUESTER_ETA_SET' AND \"recordId\"='$R1' ORDER BY \"createdAt\" DESC LIMIT 1")
[ "$AUD_G" = "$G1" ] || fail "requester ETA audit missing sharedTripId: '$AUD_G'"
echo "$AUD_T" | grep -q "$DOC2" || fail "requester ETA audit missing appliedToRequests doc B: $AUD_T"
echo "✓ requester ETA $ETA_A2 synced; partner notified; audit group $AUD_G"

echo "PASS — §24 shared-trip Depart/ETA sync verified live on Testing :8030"
