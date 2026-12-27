#!/usr/bin/env bash
# Read-only live check of Phase 7 b3/b4 on the :8030 testing stack.
set -u
BASE="http://127.0.0.1:3011/api"
UID_ADMIN=$(docker exec ams-test-db-1 psql -U ams -d ams -tAc "SELECT id FROM users WHERE username='sysadmin'" | tr -d '\r\n')
TOK=$(docker exec ams-test-backend-1 node -e "const jwt=require('jsonwebtoken'); console.log(jwt.sign({sub:process.argv[1],username:'sysadmin'}, process.env.JWT_SECRET,{expiresIn:'10m'}))" "$UID_ADMIN")
fail=0
pass() { echo "PASS — $1"; }
bad() { echo "FAIL — $1"; fail=1; }
info() { echo "INFO — $1"; }

health=$(curl -s -o /tmp/p7b4-health.json -w '%{http_code}' "$BASE/health")
[ "$health" = "200" ] && pass "health 200" || bad "health=$health"
curl -s -o /tmp/p7b4-settings.json -w '%{http_code}' -H "Authorization: Bearer $TOK" "$BASE/settings/telegram" | grep -q '^200$' && pass "GET /settings/telegram 200" || bad "GET /settings/telegram failed"
curl -s -o /tmp/p7b4-notifs.json -w '%{http_code}' -H "Authorization: Bearer $TOK" "$BASE/notifications?page=1&pageSize=5" | grep -q '^200$' && pass "GET /notifications 200" || bad "GET /notifications failed"

python3 - <<'PY'
import json, re
s = open('/tmp/p7b4-settings.json', encoding='utf-8').read()
expected = {
  'carWaitingHandoverAdminTitle': 'Driver handover waiting — {doc}',
  'carWaitingHandoverAdminBody': '{vehicle}: {oldDriver} → {driver}. Waiting for Hand Over and Take Over with the handover odometer.',
  'carOdoSupersededTitle': 'Start odometer superseded — {doc}',
  'carOdoSupersededBody': 'The earlier start odometer {km} km on {vehicle} is no longer used after the driver/car change.',
}
ok = True
try:
    d = json.loads(s)
except Exception as e:
    print('FAIL — settings JSON parse:', e); raise SystemExit(1)
tpl = None
def find_tpl(x):
    if isinstance(x, dict):
        if 'carWaitingHandoverAdminTitle' in x:
            return x
        for v in x.values():
            r = find_tpl(v)
            if r is not None: return r
    elif isinstance(x, list):
        for v in x:
            r = find_tpl(v)
            if r is not None: return r
    return None
tpl = find_tpl(d)
if tpl is None:
    print('FAIL — new template keys not in GET /settings/telegram response'); raise SystemExit(1)
print('PASS — GET /settings/telegram exposes all 4 new template keys')
for k, v in expected.items():
    if tpl.get(k) == v:
        print('PASS — default value live: ' + k)
    else:
        print('FAIL — default value mismatch: %s -> %r' % (k, tpl.get(k))); ok = False
n = json.loads(open('/tmp/p7b4-notifs.json', encoding='utf-8').read())
print('INFO — notifications API shape keys: %s' % (', '.join(sorted(n.keys())) if isinstance(n, dict) else type(n).__name__))
if not ok: raise SystemExit(1)
PY
[ $? -eq 0 ] || fail=1

docker exec ams-test-backend-1 sh -c "grep -q 'carWaitingHandoverAdminTitle' /app/dist/cars/cars.service.js && grep -q 'CAR_ODO_SUPERSEDED' /app/dist/cars/cars.service.js && grep -q 'CAR_REQUESTER_OVERDUE' /app/dist/cars/trip-reminders.service.js && grep -q 'CAR_TRIP_CHANGED' /app/dist/cars/cars.service.js && grep -q 'CAR_WAITING_REPLACEMENT' /app/dist/cars/cars.service.js && grep -q 'CAR_WAITING_HANDOVER' /app/dist/cars/cars.service.js" \
  && pass "backend dist contains all 5 b3 call-site types + new template key" || bad "backend dist check failed"
docker exec ams-test-frontend-1 sh -c "grep -rlq 'CAR_WAITING_HANDOVER' /usr/share/nginx/html/assets && grep -rlq 'CAR_ODO_SUPERSEDED' /usr/share/nginx/html/assets && grep -rlq 'CAR_REQUESTER_OVERDUE' /usr/share/nginx/html/assets" \
  && pass "frontend served assets contain new NotificationBell TYPE_META types" || bad "frontend asset check failed"

vals=$(docker exec ams-test-db-1 psql -U ams -d ams -tAc "SELECT string_agg(enumlabel, ',' ORDER BY enumlabel) FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='NotificationType' AND e.enumlabel IN ('CAR_WAITING_HANDOVER','CAR_WAITING_REPLACEMENT','CAR_TRIP_CHANGED','CAR_ODO_SUPERSEDED','CAR_REQUESTER_OVERDUE')" | tr -d '\r\n')
[ "$vals" = "CAR_ODO_SUPERSEDED,CAR_REQUESTER_OVERDUE,CAR_TRIP_CHANGED,CAR_WAITING_HANDOVER,CAR_WAITING_REPLACEMENT" ] && pass "test DB NotificationType has all 5 new values" || bad "enum check: $vals"
cnt=$(docker exec ams-test-db-1 psql -U ams -d ams -tAc "SELECT count(*) FROM notifications WHERE type::text IN ('CAR_WAITING_HANDOVER','CAR_WAITING_REPLACEMENT','CAR_TRIP_CHANGED','CAR_ODO_SUPERSEDED','CAR_REQUESTER_OVERDUE')" | tr -d '\r\n')
info "live notifications with the 5 new types: $cnt (read-only check; no test data created)"

prod_health=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:80/)
prod_start=$(docker inspect --format '{{.State.StartedAt}}' ams-backend-1)
[ "$prod_health" = "200" ] && pass "production :80 health 200" || bad "production :80 health $prod_health"
[ "$prod_start" = "2026-12-24T10:46:39.599585507Z" ] && pass "production backend StartedAt unchanged ($prod_start)" || bad "production StartedAt changed: $prod_start"

[ $fail -eq 0 ] && echo "RESULT: PASS" || { echo "RESULT: FAIL"; exit 1; }
