#!/usr/bin/env bash
# =============================================================
# AMS — Deploy the TESTING stack on this server (192.168.100.117).
# TESTING = project "ams-test" → UI http://192.168.100.117:8030
# (PRODUCTION = project "ams" on the plain :80 URL — deploy-prod.sh)
#
# What it does that plain `up -d --build` forgets:
#   1. pulls the latest code first — a stale checkout silently re-deploys old
#      bugs (this is how the CarPanel React #310 crash survived a "deploy")
#   2. rebuilds both images
#   3. stamps both images with the checkout commit (BUILD_COMMIT) and asserts
#      the running containers carry it — a stale image fails loudly instead of
#      silently shipping older code (the bundle-hash heuristic was dropped in
#      favour of this provenance check)
#
# Usage:
#   bash scripts/server/deploy-testing.sh
#   NO_PULL=1 bash scripts/server/deploy-testing.sh   # skip git pull (local edits)
#   NIGHT_HOUR=23:30 bash scripts/server/deploy-testing.sh   # night gate at another hour
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"
UI_URL="http://127.0.0.1:8030"

# Serialize with the 2-minute watchdog: it must not restart this stack while
# compose is recreating containers. Shared lock name: test.
LOCK_FILE="${AMS_DEPLOY_LOCK_DIR:-/tmp}/ams-deploy-test.lock"
exec 9>>"$LOCK_FILE"
if ! flock -w 45 9; then
  echo "ERROR: another Testing deploy or watchdog restart is still running — stopped before pull/build/restart."
  exit 1
fi
echo "   deploy lock held: $LOCK_FILE"

COMPOSE="docker compose -f compose.yaml -f compose.test.yaml --env-file .env.test"

echo "== 1. Pull latest code =="
OLD_HEAD="$(git rev-parse --short HEAD)"
if [ "${NO_PULL:-0}" = "1" ]; then
  echo "   NO_PULL=1 — skipping git pull (deploying local checkout $OLD_HEAD)"
else
  git pull --ff-only origin main
fi
NEW_HEAD="$(git rev-parse --short HEAD)"
[ "$OLD_HEAD" = "$NEW_HEAD" ] && echo "   checkout unchanged ($NEW_HEAD)" || echo "   updated: $OLD_HEAD -> $NEW_HEAD"
# Stamped into BOTH images at build time (compose.yaml build args) — step 5
# asserts the running containers still carry it, so a cache-lie/stale image
# fails the deploy loudly instead of silently shipping older code.
export BUILD_COMMIT="$NEW_HEAD"

echo "== 2. Rebuild the stack images =="
$COMPOSE build

echo "== 2b. Night-clock test gate (one night hour, on the image just built) =="
# The whole suite once at 03:00 Yangon, inside the image built above — see
# scripts/server/night-gate.sh. Red → this script stops here and :8030 keeps
# serving the previous build. NIGHT_HOUR=23:30 picks another hour.
bash "$DIR/scripts/server/night-gate.sh" \
  "${GATE_IMAGE:-ams-test-backend:latest}" "$NEW_HEAD" ":8030"

echo "== 2c. Restart the TESTING stack (UI :8030) =="
$COMPOSE up -d

echo "== 2d. Uploads volume guard =="
# A volume that is not actually mounted is worse than no backup: the files are
# written into the container's writable layer, survive until the next recreate and
# then vanish (29 uploads were lost exactly this way on 2026-11-30). The image
# cannot see its own compose file, so the mount is asserted from the host.
PC_MOUNT="docker compose -f compose.yaml -f compose.test.yaml --env-file .env.test"
BACK_CID="$($PC_MOUNT ps -q backend 2>/dev/null || true)"
MOUNTS="$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$BACK_CID" 2>/dev/null || true)"
case " $MOUNTS " in
  *" /app/uploads "*)
    echo "   OK — /app/uploads is a mounted volume (survives recreates)" ;;
  *)
    echo "ERROR: the running backend has NO mount at /app/uploads (mounts: ${MOUNTS:-none})"
    echo "       Uploads would be written into the container layer and lost on the next recreate."
    echo "       Fix the volumes: mapping in compose.yaml (uploads_data:/app/uploads) before deploying."
    exit 1 ;;
esac

echo "== 3. Health check =="
sleep 6
curl -fsS "$UI_URL/api/health" && echo
UP_STATUS="$(curl -s "$UI_URL/api/health" | sed -n 's/.*"status":"\([a-z-]*\)","path".*/\1/p')"
[ "${UP_STATUS:-unknown}" = "ok" ] \
  && echo "   uploads: ok" \
  || echo "   ⚠️  uploads status: ${UP_STATUS:-unknown} — check 'docker logs ams-test-backend-1'"
$COMPOSE ps

echo "== 4. Build provenance (stale-image guard) =="
BACK_STAMP="$($COMPOSE exec -T backend cat /app/dist/BUILD_COMMIT 2>/dev/null || echo MISSING)"
FRONT_STAMP="$($COMPOSE exec -T frontend cat /BUILD_COMMIT 2>/dev/null || echo MISSING)"
echo "   checkout: $NEW_HEAD   backend image: $BACK_STAMP   frontend image: $FRONT_STAMP"
if [ "$BACK_STAMP" != "$NEW_HEAD" ] || [ "$FRONT_STAMP" != "$NEW_HEAD" ]; then
  echo "ERROR: running artifacts were NOT built from checkout $NEW_HEAD — stale image detected!"
  echo "       rebuild with: $COMPOSE build --no-cache && $COMPOSE up -d"
  exit 1
fi
echo "   OK — both images built from this checkout"
echo "== 5. Odo-status parity gate (deploy gate) =="
# Plan §19 R3: verify reports/history against independent ACTIVE-leg SQL on
# the stack that just came up (read-only probe).
GATE_LOG="$(mktemp /tmp/ams-parity-gate.XXXXXX)"
if ! BASE=http://127.0.0.1:3011/api UI=http://127.0.0.1:8030 DB=ams-test-db-1 BE=ams-test-backend-1 FE=ams-test-frontend-1 \
    bash "$DIR/scripts/server/verify-p7a5-odo-status-parity.sh" > "$GATE_LOG" 2>&1; then
  cat "$GATE_LOG"
  rm -f "$GATE_LOG"
  echo "ERROR: odoStatus parity / leg-history check failed on testing."
  echo "       The stack is up, but the deploy is NOT accepted — fix the parity mismatch."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         git revert --no-edit $NEW_HEAD        # or: git checkout <good-commit>"
  echo "         NO_PULL=1 bash scripts/server/deploy-testing.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  echo "       If only the gate is broken and the code is fine: repair the parity path, then re-run"
  echo "         bash scripts/server/deploy-testing.sh"
  exit 1
fi
grep -E "^(PASS|RESULT|probe exit|FAIL)" "$GATE_LOG" || true
rm -f "$GATE_LOG"
echo "   OK — odoStatus active-leg SQL parity + leg history lists PASS"
echo "== 6. SSE auth smoke test (deploy gate) =="
# The stream moved to fetch + Authorization header; this fails the deploy
# instead of letting a broken live-update path ship quietly.
GATE_LOG="$(mktemp /tmp/ams-sse-gate.XXXXXX)"
if !  bash "$DIR/scripts/server/verify-sse.sh" > "$GATE_LOG" 2>&1; then
  cat "$GATE_LOG"
  rm -f "$GATE_LOG"
  echo "ERROR: /api/events did not stream with an Authorization header on testing."
  echo "       The stack is up, but the deploy is NOT accepted — fix the SSE auth path."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         git revert --no-edit $NEW_HEAD        # or: git checkout <good-commit>"
  echo "         NO_PULL=1 bash scripts/server/deploy-testing.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  echo "       If only the gate is broken and the code is fine: repair the SSE path, then re-run"
  echo "         bash scripts/server/deploy-testing.sh"
  exit 1
fi
grep -E "^(   401|PASS)" "$GATE_LOG" || true
rm -f "$GATE_LOG"
echo "   OK — live updates stream with the Authorization header"
echo "== 7. Ferry live E2E gate (deploy gate) =="
# W3/W4: drive the real /ferry flow against this Testing stack, including a
# late return photo after number-first close. The script creates its own temp
# fixtures and restores them; it never touches Production.
GATE_LOG="$(mktemp /tmp/ams-ferry-e2e.XXXXXX)"
FERRY_SCRIPT_REMOTE=/tmp/verify-ferry-e2e-gate.js
cleanup_ferry_gate() {
  docker exec ams-test-backend-1 rm -f "$FERRY_SCRIPT_REMOTE" >/dev/null 2>&1 || true
  rm -f "$GATE_LOG"
}
if ! docker cp "$DIR/scripts/server/verify-ferry-e2e.js" "ams-test-backend-1:$FERRY_SCRIPT_REMOTE" > "$GATE_LOG" 2>&1 \
  || ! docker exec -e CLAMAV_ENABLED=false ams-test-backend-1 \
      node "$FERRY_SCRIPT_REMOTE" >> "$GATE_LOG" 2>&1 \
  || ! grep -Eq '[1-9][0-9]* passed, 0 failed' "$GATE_LOG"; then
  cat "$GATE_LOG"
  cleanup_ferry_gate
  echo "ERROR: live ferry E2E failed on testing."
  echo "       The stack is up, but the deploy is NOT accepted — fix the ferry flow."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         git revert --no-edit $NEW_HEAD        # or: git checkout <good-commit>"
  echo "         NO_PULL=1 bash scripts/server/deploy-testing.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  exit 1
fi
grep -E '[1-9][0-9]* passed, 0 failed' "$GATE_LOG" | tail -1
cleanup_ferry_gate
echo "   OK — ferry E2E passed and restored its temp fixtures"


echo
echo "DONE — TESTING UI: http://192.168.100.117:8030  (PRODUCTION on :80; Ctrl+Shift+R in the browser after deploys!)"
