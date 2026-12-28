#!/bin/bash
# =============================================================
# Phase 7 (a5) — dedicated read-only probe: odoStatus ACTIVE-leg SQL
# parity (leg mode vs reports) + a4 history leg lists.
#
# Compares the API reports on the running testing stack (:8030) with
# independent SQL over car_trip_legs:
#   - monthly vehicle usage total       (/cars/usage)
#   - monthly CSV ALL VEHICLES total    (/cars/usage.csv)
#   - 6-month trend last bucket          (/cars/usage/trend)
#   - requester all-time total           (/cars/usage/requesters)
#   - requester CSV TOTAL                (/cars/usage/requesters.csv)
#   - a4 correlated-history + vehicleDetail leg lists vs DB rows
#
# Read-only: SELECT queries + GET API only. Never deploys or changes data.
# Run on the server:
#   bash scripts/server/verify-p7a5-odo-status-parity.sh [YYYY-MM]
# Env: BASE (default http://127.0.0.1:3011/api), UI (:8030), DB, BE, FE
#   Production deploy gate passes BASE=http://127.0.0.1:3000/api UI=http://127.0.0.1
#   DB=ams-db-1 BE=ams-backend-1 FE=ams-frontend-1
# =============================================================
set -u

BASE=${BASE:-http://127.0.0.1:3011/api}
UI=${UI:-http://127.0.0.1:8030}
DB=${DB:-ams-test-db-1}
BE=${BE:-ams-test-backend-1}
FE=${FE:-ams-test-frontend-1}
MONTH=${1:-$(python3 -c "import datetime as d; print(d.datetime.now(d.timezone(d.timedelta(hours=6,minutes=30))).strftime('%Y-%m'))")}

FAIL=0
pass() { echo "PASS — $1"; }
fail() { echo "FAIL — $1"; FAIL=1; }
info() { echo "INFO — $1"; }

psql_t() { docker exec "$DB" psql -U ams -d ams -tAc "$1" | tr -d '\r\n'; }

echo "== Phase 7 (a5) odoStatus parity probe — month $MONTH =="
echo "health: $(curl -s -o /dev/null -w '%{http_code}' "$UI/api/health")"
echo "provenance: backend=$(docker exec "$BE" cat /app/dist/BUILD_COMMIT 2>/dev/null) frontend=$(docker exec "$FE" cat /BUILD_COMMIT 2>/dev/null)"

# ---- preconditions ----
MIG=$(psql_t "SELECT count(*) FROM _prisma_migrations WHERE migration_name='20261227140000_phase7_leg_odo_status' AND finished_at IS NOT NULL;")
[ "$MIG" = "1" ] && pass "migration 20261227140000_phase7_leg_odo_status applied" || fail "migration 20261227140000_phase7_leg_odo_status not applied"

COLCHECK=$(psql_t "SELECT count(*) FROM information_schema.columns WHERE table_name='car_trip_legs' AND column_name='odoStatus';")
[ "$COLCHECK" = "1" ] && pass "car_trip_legs.odoStatus column exists" || fail "car_trip_legs.odoStatus column missing"
CONCHECK=$(psql_t "SELECT count(*) FROM pg_constraint WHERE conname='car_trip_legs_odoStatus_check';")
[ "$CONCHECK" = "1" ] && pass "CHECK constraint car_trip_legs_odoStatus_check exists" || fail "CHECK constraint missing"

FLAG=$(psql_t "SELECT value FROM system_settings WHERE key='car.leg_model';")
case "$FLAG" in
  1|true) pass "car.leg_model flag is ON ($FLAG)" ;;
  *) fail "car.leg_model flag is OFF ('$FLAG') — parity needs leg mode"; echo "RESULT: FAIL"; exit 1 ;;
esac

echo "odoStatus distribution:"
docker exec "$DB" psql -U ams -d ams -tAc "SELECT status, \"odoStatus\", count(*) FROM car_trip_legs GROUP BY 1,2 ORDER BY 1,2;"

# ---- token + API snapshots ----
UID_ADMIN=$(psql_t "SELECT id FROM users WHERE username='admin1';")
TOK=$(docker exec "$BE" node -e "const jwt=require('jsonwebtoken'); console.log(jwt.sign({sub:process.argv[1],username:'admin1'}, process.env.JWT_SECRET,{expiresIn:'10m'}))" "$UID_ADMIN")

curl -fsS -H "Authorization: Bearer $TOK" "$BASE/cars/usage?month=$MONTH" > /tmp/p7a5-usage.json || { fail "GET /cars/usage"; echo "RESULT: FAIL"; exit 1; }
curl -fsS -H "Authorization: Bearer $TOK" "$BASE/cars/usage.csv?month=$MONTH" > /tmp/p7a5-usage.csv || { fail "GET /cars/usage.csv"; echo "RESULT: FAIL"; exit 1; }
curl -fsS -H "Authorization: Bearer $TOK" "$BASE/cars/usage/trend?month=$MONTH&months=6" > /tmp/p7a5-trend.json || { fail "GET /cars/usage/trend"; echo "RESULT: FAIL"; exit 1; }
curl -fsS -H "Authorization: Bearer $TOK" "$BASE/cars/usage/requesters?page=1&limit=50" > /tmp/p7a5-req.json || { fail "GET /cars/usage/requesters"; echo "RESULT: FAIL"; exit 1; }
curl -fsS -H "Authorization: Bearer $TOK" "$BASE/cars/usage/requesters.csv" > /tmp/p7a5-req.csv || { fail "GET /cars/usage/requesters.csv"; echo "RESULT: FAIL"; exit 1; }

python3 - "$MONTH" "$DB" "$BASE" "$TOK" <<'PY'
import csv, io, json, subprocess, sys, urllib.request

month, DB, BASE, TOK = sys.argv[1:5]

def psql(sql):
    out = subprocess.check_output(
        ['docker', 'exec', DB, 'psql', '-U', 'ams', '-d', 'ams', '-tAc', sql],
        text=True, stderr=subprocess.DEVNULL)
    return out.strip()

import datetime as d
y, m = map(int, month.split('-'))
tz = d.timezone(d.timedelta(hours=6, minutes=30))
S = d.datetime(y, m, 1, tzinfo=tz).astimezone(d.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
E = d.datetime(ny, nm, 1, tzinfo=tz).astimezone(d.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')

fails = []
def check(name, got, want, detail=''):
    ok = str(got) == str(want)
    print(f"{'PASS' if ok else 'FAIL'} — {name}: api={got} sql={want}{(' (' + detail + ')') if detail else ''}")
    if not ok:
        fails.append(name)

def leg_total(active_only):
    filt = "l.\"odoStatus\" = 'ACTIVE' AND" if active_only else ''
    sql = f"""
WITH w AS (
  SELECT l.id, l."requestId", l."vehicleId", l."startOdoKm", l."endOdoKm",
         l."startOdoAt", l."endOdoAt", cr."sharedTripId", cr."startDate"
  FROM car_trip_legs l
  LEFT JOIN car_requests cr ON cr.id = l."carRequestId"
  WHERE {filt} (
      (cr."startDate" >= '{S}'::timestamptz AND cr."startDate" < '{E}'::timestamptz)
      OR (cr.id IS NULL AND (
            (l."startOdoAt" >= '{S}'::timestamptz AND l."startOdoAt" < '{E}'::timestamptz)
         OR (l."endOdoAt" >= '{S}'::timestamptz AND l."endOdoAt" < '{E}'::timestamptz)))
    )
), own AS (
  SELECT DISTINCT ON ("sharedTripId") "sharedTripId", "requestId" AS owner
  FROM w WHERE "sharedTripId" IS NOT NULL AND "startOdoKm" IS NOT NULL AND "endOdoKm" IS NOT NULL
  ORDER BY "sharedTripId", "endOdoAt" ASC NULLS LAST, "startOdoAt" ASC NULLS LAST
)
SELECT COALESCE(SUM(w."endOdoKm" - w."startOdoKm"), 0)
FROM w LEFT JOIN own ON own."sharedTripId" = w."sharedTripId"
WHERE w."startOdoKm" IS NOT NULL AND w."endOdoKm" IS NOT NULL AND w."endOdoKm" >= w."startOdoKm"
  AND (w."sharedTripId" IS NULL OR w."requestId" = own.owner);
"""
    return int(float(psql(sql) or 0))

ferry = int(float(psql(f"""
SELECT COALESCE(SUM("endOdoKm" - "startOdoKm"), 0) FROM ferry_trips
WHERE status='CLOSED' AND "startedAt" >= '{S}'::timestamptz AND "startedAt" < '{E}'::timestamptz
  AND "startOdoKm" IS NOT NULL AND "endOdoKm" IS NOT NULL;""") or 0))

active_leg = leg_total(True)
all_leg = leg_total(False)
non_active_with_odo = int(psql("""
SELECT count(*) FROM car_trip_legs WHERE "odoStatus" <> 'ACTIVE'
  AND "startOdoKm" IS NOT NULL AND "endOdoKm" IS NOT NULL;""") or 0)
non_active_total = int(psql("""
SELECT count(*) FROM car_trip_legs WHERE "odoStatus" <> 'ACTIVE';""") or 0)

expected = active_leg + ferry
print(f"INFO — SQL active legs={active_leg} + closed ferry={ferry} = {expected}; non-ACTIVE legs={non_active_total} (with both readings={non_active_with_odo}); all-leg monthly sum={all_leg}")
if non_active_with_odo > 0 and non_active_total > 0 and all_leg == active_leg:
    print("WARN — non-ACTIVE legs have readings but all-leg sum equals active sum (check filter)")
if non_active_with_odo > 0 and all_leg != active_leg:
    print(f"PASS — non-ACTIVE legs with readings excluded: all-leg {all_leg} != active {active_leg}")
else:
    print("INFO — no non-ACTIVE leg with both readings in live DB (exclusion covered by car-odometer unit tests)")

usage = json.load(open('/tmp/p7a5-usage.json'))
check("monthly usage grandTotalKm vs active-leg SQL + closed ferry", usage.get('grandTotalKm'), expected)

trend = json.load(open('/tmp/p7a5-trend.json'))
last = trend['months'][-1]
trend_km = sum(next((x['totalKm'] for x in v['series'] if x['month'] == last), 0) for v in trend['vehicles'])
check(f"usage trend {last} vs active-leg SQL + closed ferry", trend_km, expected)

# usage.csv ALL VEHICLES total: columns include Distance km
with open('/tmp/p7a5-usage.csv', encoding='utf-8-sig', newline='') as f:
    rows = list(csv.reader(f))
hdr = rows[0]
dist_i = hdr.index('Distance km')
allrow = next((r for r in rows if r and r[0] == 'ALL VEHICLES'), None)
csv_total = int(float(allrow[dist_i])) if allrow and allrow[dist_i] not in ('', None) else 0
check("usage CSV ALL VEHICLES Distance km", csv_total, expected)

# requester usage all-time: active legs (+ shared dedupe per owning booking)
req_sql = """
WITH legs AS (
  SELECT cr.id AS cr_id, cr."sharedTripId", cr."startDate", rd."requesterId",
         l."startOdoKm", l."endOdoKm"
  FROM car_trip_legs l
  JOIN car_requests cr ON cr.id = l."carRequestId"
  JOIN request_documents rd ON rd.id = cr."requestId"
  WHERE l."odoStatus" = 'ACTIVE' AND rd."requesterId" IS NOT NULL
), owners AS (
  SELECT DISTINCT ON ("sharedTripId") "sharedTripId", cr_id AS owner_cr
  FROM legs WHERE "sharedTripId" IS NOT NULL AND "startOdoKm" IS NOT NULL AND "endOdoKm" IS NOT NULL
    AND "endOdoKm" >= "startOdoKm"
  ORDER BY "sharedTripId", "startDate" ASC, cr_id ASC
)
SELECT COALESCE(SUM(l."endOdoKm" - l."startOdoKm"), 0)
FROM legs l LEFT JOIN owners o ON o."sharedTripId" = l."sharedTripId"
WHERE l."startOdoKm" IS NOT NULL AND l."endOdoKm" IS NOT NULL
  AND l."endOdoKm" >= l."startOdoKm"
  AND (l."sharedTripId" IS NULL OR l.cr_id = o.owner_cr);
"""
req_sql_total = int(float(psql(req_sql) or 0))
req = json.load(open('/tmp/p7a5-req.json'))
req_api_total = None
t = req.get('totals')
if isinstance(t, dict):
    req_api_total = t.get('km')
elif isinstance(t, (int, float)):
    req_api_total = t
if req_api_total is None and isinstance(req.get('requesters'), list):
    req_api_total = sum(r.get('km', 0) for r in req['requesters'])
check("requester usage all-time km vs active-leg SQL", req_api_total, req_sql_total)

with open('/tmp/p7a5-req.csv', encoding='utf-8-sig', newline='') as f:
    rrows = list(csv.reader(f))
tot = next((r for r in rrows if r and r[0] == 'TOTAL'), None)
rcsv_total = int(float(tot[-1])) if tot and tot[-1] not in ('', None) else 0
check("requester CSV TOTAL Distance km", rcsv_total, req_sql_total)

# ---- a4: correlated-history / vehicleDetail leg lists ----
def api_get(path):
    r = urllib.request.Request(BASE + path, headers={'Authorization': 'Bearer ' + TOK})
    with urllib.request.urlopen(r) as resp:
        return json.load(resp)

drv = psql("""SELECT "driverId" FROM car_trip_legs WHERE "driverId" IS NOT NULL
GROUP BY 1 ORDER BY count(*) DESC LIMIT 1;""").splitlines()[0]
if drv:
    ch = api_get(f'/fleet/drivers/{drv}/correlated-history')
    asg = ch.get('assignments', [])
    db_counts = {}
    for line in psql("""SELECT "assignmentId", count(*) FROM car_trip_legs
WHERE "assignmentId" IN (SELECT id FROM car_assignments WHERE "driverId"='%s' OR "requestId" IN
  (SELECT id FROM request_documents WHERE "requesterId" = (SELECT "userId" FROM employees WHERE id =
    (SELECT "employeeId" FROM drivers WHERE id='%s'))))
GROUP BY 1;""" % (drv, drv)).splitlines():
        if '|' in line:
            k, v = line.split('|')
            db_counts[k] = int(v)
    mism = []
    for a in asg:
        want = db_counts.get(a['id'], 0)
        got = len(a.get('legs') or [])
        if got != want:
            mism.append(f"{a['id']}: api={got} db={want}")
        for l in (a.get('legs') or []):
            for field in ('seq', 'status', 'odoStatus', 'vehicle', 'driver'):
                if field not in l:
                    mism.append(f"leg {l.get('id')} missing {field}")
    if mism:
        print("FAIL — correlated-history leg lists: " + '; '.join(mism[:5]))
        fails.append('correlated-history')
    else:
        print(f"PASS — correlated-history leg lists: {len(asg)} assignment(s), {sum(len(a.get('legs') or []) for a in asg)} leg(s) match DB")

veh = psql("""SELECT "vehicleId" FROM car_trip_legs GROUP BY 1 ORDER BY count(*) DESC LIMIT 1;""").splitlines()[0]
if veh:
    vd = api_get(f'/fleet/vehicles/{veh}')
    api_legs = vd.get('legs') or []
    db_legs = int(psql(f"SELECT count(*) FROM car_trip_legs WHERE \"vehicleId\"='{veh}';") or 0)
    want_n = min(db_legs, 50)
    if len(api_legs) != want_n:
        print(f"FAIL — vehicleDetail legs: api={len(api_legs)} db={db_legs} (expected {want_n})")
        fails.append('vehicleDetail')
    else:
        missing_fields = [l.get('id') for l in api_legs if any(k not in l for k in ('seq', 'status', 'odoStatus', 'startKm', 'endKm', 'docNumber'))]
        if missing_fields:
            print("FAIL — vehicleDetail leg fields missing on: " + ', '.join(missing_fields[:5]))
            fails.append('vehicleDetail-fields')
        else:
            print(f"PASS — vehicleDetail leg list: api={len(api_legs)} db={db_legs} (take 50 cap), fields complete")

print()
if fails:
    print("RESULT: FAIL — " + ', '.join(fails))
    sys.exit(1)
print("RESULT: PASS — odoStatus active-leg SQL parity + leg history lists")
PY
RC=$?
if [ "$RC" -ne 0 ]; then FAIL=1; fi
echo "probe exit=$FAIL"
exit "$FAIL"
