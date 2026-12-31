#!/usr/bin/env bash
# =============================================================
# AMS — Deploy PRODUCTION stack on 192.168.100.117
#
# PRODUCTION = project "ams" → UI http://192.168.100.117/ (:80)
# (Testing = project "ams-test" on :8030 — see deploy-testing.sh)
#
# Usage:
#   ROLLBACK_COMMIT=<sha> bash scripts/server/deploy-prod.sh  # required: previous known-good commit
#   ROLLBACK_COMMIT=<sha> NO_PULL=1 bash scripts/server/deploy-prod.sh    # deploy local edits
#   ROLLBACK_COMMIT=<sha> REBUILD=0 bash scripts/server/deploy-prod.sh    # up without rebuild
#   ROLLBACK_COMMIT=<sha> NIGHT_HOUR=23:30 bash scripts/server/deploy-prod.sh  # night gate at another hour
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"

# Serialize with the 2-minute watchdog: it must not restart Production while
# compose is recreating containers. Shared lock name: prod.
LOCK_FILE="${AMS_DEPLOY_LOCK_DIR:-/tmp}/ams-deploy-prod.lock"
exec 9>>"$LOCK_FILE"
if ! flock -w 45 9; then
  echo "ERROR: another Production deploy or watchdog restart is still running — stopped before pull/build/restart."
  exit 1
fi
echo "   deploy lock held: $LOCK_FILE"

echo "== 0. Pre-deploy reminder — read docs/DEPLOYMENT.md Section 6 and Rollback A first =="
# Read-only: find the build that is serving production right now, before any
# pull, build or container restart can change it.
CURRENT_PROD_COMMIT="$(docker exec ams-backend-1 cat /app/dist/BUILD_COMMIT 2>/dev/null | tr -d '[:space:]' || true)"
echo "   Read docs/DEPLOYMENT.md Section 6 (Deploy — Production) and its Rollback A method first."
echo "   current production BUILD_COMMIT: ${CURRENT_PROD_COMMIT:-UNKNOWN}"
if [ -z "${ROLLBACK_COMMIT:-}" ]; then
  echo "ERROR: ROLLBACK_COMMIT is not set — production deploy stopped before any build or restart."
  echo "       Record the current known-good production commit in the deploy notes, then re-run:"
  echo "         ROLLBACK_COMMIT=${CURRENT_PROD_COMMIT:-<previous-good-commit>} bash scripts/server/deploy-prod.sh"
  exit 1
fi
# The rollback target must be a real commit in this repo, not just a string.
# A typo or a sha from another repo would only surface after the deploy broke.
if ! printf '%s' "$ROLLBACK_COMMIT" | grep -Eq '^[0-9a-fA-F]{4,40}$'; then
  echo "ERROR: ROLLBACK_COMMIT is not a git commit hash: $ROLLBACK_COMMIT — production deploy stopped before pull, build or restart."
  echo "       Give the full or short sha of a known-good commit (git log --oneline -10)."
  exit 1
fi
ROLLBACK_SHA="$(git rev-parse --verify --quiet "${ROLLBACK_COMMIT}^{commit}" 2>/dev/null || true)"
if [ -z "$ROLLBACK_SHA" ]; then
  echo "ERROR: git commit not found: $ROLLBACK_COMMIT — production deploy stopped before pull, build or restart."
  echo "       Check the sha in this repo: git log --oneline -10"
  exit 1
fi
echo "   rollback target (ROLLBACK_COMMIT): $ROLLBACK_COMMIT ($ROLLBACK_SHA)"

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
# The whole suite once at 03:00 Yangon, inside the image built above — see
# scripts/server/night-gate.sh. Red → this script stops here and :80 keeps
# serving the previous build. NIGHT_HOUR=23:30 picks another hour.
if [ "${REBUILD:-1}" = "1" ]; then
  GATE_ALLOW_STALE=0
else
  echo "   REBUILD=0 — the gate runs on the existing image (its node_modules predate this checkout)"
  GATE_ALLOW_STALE=1
fi
GATE_ALLOW_STALE="$GATE_ALLOW_STALE" bash "$DIR/scripts/server/night-gate.sh" \
  "${GATE_IMAGE:-ams-backend:latest}" "$NEW_HEAD" ":80"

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
echo "== 5. Odo-status parity gate (deploy gate) =="
# Plan §19 R3: verify reports/history against independent ACTIVE-leg SQL on
# the stack that just came up (read-only probe).
GATE_LOG="$(mktemp /tmp/ams-parity-gate.XXXXXX)"
if ! BASE=http://127.0.0.1:3000/api UI=http://127.0.0.1 DB=ams-db-1 BE=ams-backend-1 FE=ams-frontend-1 \
    bash "$DIR/scripts/server/verify-p7a5-odo-status-parity.sh" > "$GATE_LOG" 2>&1; then
  cat "$GATE_LOG"
  rm -f "$GATE_LOG"
  echo "ERROR: odoStatus parity / leg-history check failed on production."
  echo "       The stack is up, but the deploy is NOT accepted — fix the parity mismatch."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         ROLLBACK_COMMIT=${ROLLBACK_COMMIT:-<good-commit>} NO_PULL=1 bash scripts/server/deploy-prod.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  echo "       If only the gate is broken and the code is fine: repair the parity path, then re-run"
  echo "         ROLLBACK_COMMIT=${ROLLBACK_COMMIT:-<good-commit>} bash scripts/server/deploy-prod.sh"
  exit 1
fi
grep -E "^(PASS|RESULT|probe exit|FAIL)" "$GATE_LOG" || true
rm -f "$GATE_LOG"
echo "   OK — odoStatus active-leg SQL parity + leg history lists PASS"
echo "== 6. SSE auth smoke test (deploy gate) =="
# The stream moved to fetch + Authorization header; this fails the deploy
# instead of letting a broken live-update path ship quietly.
GATE_LOG="$(mktemp /tmp/ams-sse-gate.XXXXXX)"
if ! SSE_BASE=http://127.0.0.1:3000/api SSE_DB=ams-db-1 SSE_BACKEND=ams-backend-1 SSE_COMPOSE_FILE=compose.prod.yaml SSE_ENV_FILE=.env.prod bash "$DIR/scripts/server/verify-sse.sh" > "$GATE_LOG" 2>&1; then
  cat "$GATE_LOG"
  rm -f "$GATE_LOG"
  echo "ERROR: /api/events did not stream with an Authorization header on production."
  echo "       The stack is up, but the deploy is NOT accepted — fix the SSE auth path."
  echo
  echo "       Nothing was rolled back for you: the new build is LIVE on this stack right now."
  echo "       To go back by hand — first find the last commit that passed this gate:"
  echo "         git log --oneline -5"
  echo "         git revert --no-edit $NEW_HEAD        # or: git checkout <good-commit>"
  echo "         ROLLBACK_COMMIT=${ROLLBACK_COMMIT:-<good-commit>} NO_PULL=1 bash scripts/server/deploy-prod.sh"
  echo "       (the revert is a local commit, so the stack is rebuilt from it; the gate runs again)"
  echo "       If only the gate is broken and the code is fine: repair the SSE path, then re-run"
  echo "         ROLLBACK_COMMIT=${ROLLBACK_COMMIT:-<good-commit>} bash scripts/server/deploy-prod.sh"
  exit 1
fi
grep -E "^(   401|PASS)" "$GATE_LOG" || true
rm -f "$GATE_LOG"
echo "   OK — live updates stream with the Authorization header"


echo "DONE — PRODUCTION UI: http://192.168.100.117/  (Testing on :8030; Ctrl+Shift+R after frontend deploys)"
