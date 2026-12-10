#!/usr/bin/env bash
# =============================================================
# AMS — Deploy PRODUCTION stack on 192.168.100.117
#
# PRODUCTION = project "ams" → UI http://192.168.100.117/ (:80)
# (Testing = project "ams-test" on :8030 — see deploy-testing.sh)
#
# Usage:
#   bash scripts/server/deploy-prod.sh              # pull + rebuild + health
#   NO_PULL=1 bash scripts/server/deploy-prod.sh    # deploy local edits
#   REBUILD=0 bash scripts/server/deploy-prod.sh    # up without rebuild
#   NIGHT_HOUR=23:30 bash scripts/server/deploy-prod.sh  # night gate at another hour
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"

echo "== 1. Pre-flight =="
test -f .env.prod || { echo "ERROR: .env.prod missing in $DIR — create it (see env/)"; exit 1; }
# stale checkout = silently re-deploying old bugs (the CarPanel #310 lesson)
OLD_HEAD="$(git rev-parse --short HEAD)"
if [ "${NO_PULL:-0}" = "1" ]; then
  echo "   NO_PULL=1 — skipping git pull (deploying local checkout $OLD_HEAD)"
else
  git pull --ff-only origin main
fi
NEW_HEAD="$(git rev-parse --short HEAD)"
echo "   checkout: $OLD_HEAD -> $NEW_HEAD"
# Stamped into BOTH images at build time (compose.yaml build args) — the
# provenance check below asserts the running containers still carry it, so a
# cache-lie/stale image fails the deploy loudly instead of silently shipping
# older code (the CarPanel #310 lesson, the tb.js stale-bundle lesson).
export BUILD_COMMIT="$NEW_HEAD"

echo "== 1b. Archive the chunks of the build being replaced =="
# Every build gives the route chunks new hashes and the new image does not carry
# the old ones, so a tab that was opened before this deploy asks for a file that
# no longer exists: "Failed to fetch dynamically imported module", right in the
# middle of someone's form. Copy the outgoing build's assets into the archive
# nginx serves at /_archive/assets/ and let the app keep working until the tab is
# reloaded. -n never overwrites, so a hash keeps the copy of the build that
# actually shipped it; anything older than ARCHIVE_DAYS is pruned every deploy.
PC_PRE="docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod"
ARCHIVE_DAYS=4
if $PC_PRE exec -T frontend sh -c '
      days="$1"
      mountpoint -q /usr/share/nginx/html/_archive || exit 7
      mkdir -p /usr/share/nginx/html/_archive/assets
      cp -p -n /usr/share/nginx/html/assets/* /usr/share/nginx/html/_archive/assets/ 2>/dev/null
      find /usr/share/nginx/html/_archive/assets -type f -mtime +"$days" -delete 2>/dev/null
      echo "   archive: $(ls /usr/share/nginx/html/_archive/assets | wc -l) chunks kept (last $days days)"
    ' sh "$ARCHIVE_DAYS"; then
  :
else
  # First deploy that adds the mount: the running frontend predates it, so pull
  # the outgoing build out through docker cp instead of losing it.
  mkdir -p frontend/asset-archive/assets
  CID="$($PC_PRE ps -q frontend 2>/dev/null || true)"
  if [ -n "${CID:-}" ] && docker cp "$CID:/usr/share/nginx/html/assets/." frontend/asset-archive/assets/ 2>/dev/null; then
    echo "   archive: $(ls frontend/asset-archive/assets | wc -l) chunks kept (pulled from the outgoing container)"
  else
    echo "   nothing running to archive yet"
  fi
fi

echo "== 2. Build the PRODUCTION images (project: ams — UI :80) =="
PC_PROD="docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod"
BUILD_FLAG="--build"
if [ "${REBUILD:-1}" = "1" ]; then
  $PC_PROD build
else
  echo "   REBUILD=0 — reusing the images already on this host"
  BUILD_FLAG=""
fi

echo "== 2b. Night-clock test gate (one night hour, on the image just built) =="
# A test that reads the wall clock passes all afternoon and fails at night —
# telegram-car-request and ferry-reminders shipped that way. Before anything is
# swapped, replay the whole suite once with the clock moved to 03:00 Yangon
# (test/run-hours.js) ON THE IMAGE BUILT ABOVE: the gate then uses the same
# node_modules and Prisma client this release ships, not the previous build's.
# A red hour stops here, and :80 keeps serving the previous build.
# NIGHT_HOUR=23:30 picks another hour; NIGHT_HOUR=skip skips the gate.
NIGHT_HOUR="${NIGHT_HOUR:-03:00}"
GATE_IMAGE="${GATE_IMAGE:-ams-backend:latest}"
if [ "$NIGHT_HOUR" = "skip" ]; then
  echo "   NIGHT_HOUR=skip — night gate SKIPPED by the operator"
else
  docker image inspect "$GATE_IMAGE" >/dev/null 2>&1 || {
    echo "ERROR: $GATE_IMAGE not found — the build step above must produce it (or set GATE_IMAGE)"; exit 1; }
  # The gate is only worth its minute if it ran on THIS checkout's build: the
  # Dockerfile stamps the commit into /app/dist/BUILD_COMMIT at build time.
  IMG_COMMIT="$(timeout 60 docker run --rm --entrypoint sh "$GATE_IMAGE" -c 'cat /app/dist/BUILD_COMMIT 2>/dev/null' 2>/dev/null | tr -d '[:space:]')"
  if [ "${REBUILD:-1}" = "1" ] && [ "$IMG_COMMIT" != "$NEW_HEAD" ]; then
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
    echo "Nothing was swapped: :80 still serves the previous build."
    exit 1
  fi
fi

echo "== 2c. Deploy PRODUCTION stack (project: ams — UI :80) =="
$PC_PROD up -d $BUILD_FLAG

echo "== 2d. Uploads volume guard =="
# A volume that is not actually mounted is worse than no backup: the files are
# written into the container's writable layer, survive until the next recreate and
# then vanish (29 uploads were lost exactly this way on 2026-11-30). The image
# cannot see its own compose file, so the mount is asserted from the host.
PC_MOUNT="docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod"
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
curl -fsS http://127.0.0.1:3000/api/health && echo
UP_STATUS="$(curl -s http://127.0.0.1:3000/api/health | sed -n 's/.*"status":"\([a-z-]*\)","path".*/\1/p')"
[ "${UP_STATUS:-unknown}" = "ok" ] \
  && echo "   uploads: ok" \
  || echo "   ⚠️  uploads status: ${UP_STATUS:-unknown} — check 'docker logs ams-backend-1' (the boot line says which fault)"
docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod ps

echo
echo "== 4. Build provenance (stale-image guard) =="
PC="docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod"
BACK_STAMP="$($PC exec -T backend cat /app/dist/BUILD_COMMIT 2>/dev/null || echo MISSING)"
FRONT_STAMP="$($PC exec -T frontend cat /BUILD_COMMIT 2>/dev/null || echo MISSING)"
echo "   checkout: $NEW_HEAD   backend image: $BACK_STAMP   frontend image: $FRONT_STAMP"
if [ "$BACK_STAMP" != "$NEW_HEAD" ] || [ "$FRONT_STAMP" != "$NEW_HEAD" ]; then
  echo "ERROR: running artifacts were NOT built from checkout $NEW_HEAD — stale image detected!"
  echo "       rebuild with: $PC build --no-cache && $PC up -d"
  exit 1
fi
echo "   OK — both images built from this checkout"
echo "== 5. SSE auth smoke test (deploy gate) =="
# The stream moved to fetch + Authorization header; this fails the deploy
# instead of letting a broken live-update path ship quietly.
GATE_LOG="$(mktemp /tmp/ams-sse-gate.XXXXXX)"
if ! SSE_BASE=http://127.0.0.1:3000/api SSE_DB=ams-db-1 SSE_BACKEND=ams-backend-1 bash "$DIR/scripts/server/verify-sse.sh" > "$GATE_LOG" 2>&1; then
  cat "$GATE_LOG"
  rm -f "$GATE_LOG"
  echo "ERROR: /api/events did not stream with an Authorization header on production."
  echo "       The stack is up, but the deploy is NOT accepted — fix the SSE auth path."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         git revert --no-edit $NEW_HEAD        # or: git checkout <good-commit>"
  echo "         NO_PULL=1 bash scripts/server/deploy-prod.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  echo "       If only the gate is broken and the code is fine: repair the SSE path, then re-run"
  echo "         bash scripts/server/deploy-prod.sh"
  exit 1
fi
grep -E "^(   401|PASS)" "$GATE_LOG" || true
rm -f "$GATE_LOG"
echo "   OK — live updates stream with the Authorization header"


echo "DONE — PRODUCTION UI: http://192.168.100.117/  (Testing on :8030; Ctrl+Shift+R after frontend deploys)"
