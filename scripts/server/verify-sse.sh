#!/bin/bash
# Verify the SSE endpoint end-to-end: an Authorization header alone must be
# enough to open the stream and receive frames. The session JWT never travels
# in the URL, so this is the check that keeps that promise honest.
#
# Used as a DEPLOY GATE: deploy-testing.sh and deploy-prod.sh run it after the
# health check and exit non-zero when it fails, so a change that quietly breaks
# the header-based stream cannot ship.
#
# Stack under test — defaults are the TESTING stack; the deploy scripts pass
# their own (production: 127.0.0.1:3000 / ams-db-1 / ams-backend-1):
#   SSE_BASE=http://127.0.0.1:3011/api SSE_DB=ams-test-db-1 \
#     SSE_BACKEND=ams-test-backend-1 bash scripts/server/verify-sse.sh
set -u
BASE="${SSE_BASE:-http://127.0.0.1:3011/api}"
DB="${SSE_DB:-ams-test-db-1}"
BACKEND="${SSE_BACKEND:-ams-test-backend-1}"
COMPOSE_FILE="${SSE_COMPOSE_FILE:-compose.test.yaml}"
ENV_FILE="${SSE_ENV_FILE:-.env.test}"

# Resolve the backend container by compose service, not by name. After a
# restart the container is renamed (<id>_<name>), so `docker exec
# ams-test-backend-1` misses and token signing fails — the race that failed
# the 4a46e42 deploy gate. Compose always knows its own container.
resolve_backend() {
  local cid=""
  cid="$(docker compose -f compose.yaml -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps -q backend 2>/dev/null || true)"
  [ -n "${cid:-}" ] && { echo "$cid"; return 0; }
  cid="$(docker ps --filter "name=${BACKEND}" --format '{{.ID}}' 2>/dev/null | head -1 || true)"
  [ -n "${cid:-}" ] && { echo "$cid"; return 0; }
  BACKEND
}
OUT="$(mktemp /tmp/ams-sse.XXXXXX)"
trap 'rm -f "$OUT"' EXIT

echo "== SSE auth check ($BASE via $BACKEND) =="

echo "== 1. no session → 401 =="
ANON=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/events" || true)
if [ "$ANON" != "401" ]; then
  echo "FAIL — /events answered '$ANON' without an Authorization header (expected 401)"
  exit 1
fi
echo "   401 without a session"

SYSID=$(docker exec "$DB" psql -U ams -d ams -tAc \
  "SELECT id FROM users WHERE username='sysadmin' LIMIT 1" 2>/dev/null | tr -d '\r\n')
if [ -z "${SYSID:-}" ]; then
  echo "FAIL — no sysadmin row in $DB, so the check cannot open a session"
  exit 1
fi
BACKEND="$(resolve_backend)"
TOK=""
for _try in 1 2 3 4 5; do
  TOK=$(docker exec "$BACKEND" node -e \
    "const jwt=require('jsonwebtoken');console.log(jwt.sign({sub:process.argv[1],username:'sysadmin'},process.env.JWT_SECRET,{expiresIn:'5m'}))" \
    "$SYSID" 2>/dev/null | tr -d '\r\n')
  [ -n "${TOK:-}" ] && break
  BACKEND="$(resolve_backend)"
  sleep 2
done
if [ -z "${TOK:-}" ]; then
  echo "FAIL — could not sign a session token inside $BACKEND (JWT_SECRET?)"
  exit 1
fi

echo "== 2. subscribe with the Authorization header (6s window) =="
(timeout 6 curl -sN -H "Authorization: Bearer $TOK" "$BASE/events" > "$OUT" 2>&1 &)
sleep 5

echo "== 3. frames =="
# Frames are default `message` events — the payload rides on `data:`. Looking for
# `event:` would wait for a named event that @Sse never emits (see the WIRE
# FORMAT note in EventsController).
if grep -q '^data:' "$OUT"; then
  head -4 "$OUT"
  echo "PASS — /events streams frames to an Authorization header"
  exit 0
fi
echo "FAIL — no frames on /events within 6s"
cat "$OUT"
exit 1
