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
# A test that reads the wall clock passes all afternoon and fails at night —
# telegram-car-request and ferry-reminders did. Before the stack is restarted,
# replay the whole suite once with the clock moved to 03:00 Yangon
# (test/run-hours.js) ON THE IMAGE BUILT ABOVE, so the gate uses the exact
# node_modules and Prisma client this deploy ships. A red hour stops here and
# :8030 keeps serving the previous build.
# NIGHT_HOUR=23:30 picks another hour; NIGHT_HOUR=skip skips the gate.
NIGHT_HOUR="${NIGHT_HOUR:-03:00}"
GATE_IMAGE="${GATE_IMAGE:-ams-test-backend:latest}"
if [ "$NIGHT_HOUR" = "skip" ]; then
  echo "   NIGHT_HOUR=skip — night gate SKIPPED by the operator"
else
  docker image inspect "$GATE_IMAGE" >/dev/null 2>&1 || {
    echo "ERROR: $GATE_IMAGE not found — the build step above must produce it (or set GATE_IMAGE)"; exit 1; }
  # The gate is only worth its minute if it ran on THIS checkout's build: the
  # Dockerfile stamps the commit into /app/dist/BUILD_COMMIT at build time.
  IMG_COMMIT="$(timeout 60 docker run --rm --entrypoint sh "$GATE_IMAGE" -c 'cat /app/dist/BUILD_COMMIT 2>/dev/null' 2>/dev/null | tr -d '[:space:]')"
  if [ "$IMG_COMMIT" != "$NEW_HEAD" ]; then
    echo "ERROR: $GATE_IMAGE was built from ${IMG_COMMIT:-unknown}, this checkout is $NEW_HEAD"
    echo "       the gate would test the wrong build — read the build output above"
    exit 1
  fi
  echo "   image $GATE_IMAGE (BUILD_COMMIT ${IMG_COMMIT:-unknown}), hour $NIGHT_HOUR Yangon"
  if timeout 900 docker run --rm --network none \
      -v "$DIR/backend/src:/app/src:ro" \
      -v "$DIR/backend/test:/app/test:ro" \
      -v "$DIR/backend/tsconfig.json:/app/tsconfig.json:ro" \
      -w /app "$GATE_IMAGE" \
      sh -c 'node test/run-hours.js --hours "$1"' sh "$NIGHT_HOUR"; then
    echo "   OK — suite green at $NIGHT_HOUR Yangon"
  else
    echo ""
    echo "DEPLOY ABORTED — the suite is RED at $NIGHT_HOUR Yangon."
    echo "Pin the clock in that test (test/fake-clock.js) or fix the code, then deploy again."
    echo "Nothing was restarted: :8030 still serves the previous build."
    exit 1
  fi
fi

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
echo "== 5. SSE auth smoke test (deploy gate) =="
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


echo
echo "DONE — TESTING UI: http://192.168.100.117:8030  (PRODUCTION on :80; Ctrl+Shift+R in the browser after deploys!)"
