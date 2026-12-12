#!/usr/bin/env bash
# =============================================================
# AMS — Night-clock test gate, shared by deploy-prod.sh and deploy-testing.sh
#
# A test that reads the wall clock passes all afternoon and fails at night —
# telegram-car-request and ferry-reminders shipped that way. Before a deploy
# swaps anything, this replays the whole suite once with the clock moved to
# 03:00 Yangon (backend/test/run-hours.js) ON THE IMAGE JUST BUILT, so the gate
# uses the same node_modules and Prisma client the release ships. A red hour
# exits 1, the caller's `set -e` stops the deploy, and the UI keeps serving the
# previous build.
#
# Usage:
#   bash scripts/server/night-gate.sh <image> <checkout-commit> <ui-label>
#     <image>            image built from this checkout, e.g. ams-backend:latest
#     <checkout-commit>  short HEAD the image must carry in /app/dist/BUILD_COMMIT
#     <ui-label>         what keeps serving if the gate fails, e.g. ":80"
#
# Env:
#   NIGHT_HOUR=03:00   hour to simulate (Yangon); "skip" skips the gate
#   GATE_ALLOW_STALE=1 accept an image whose BUILD_COMMIT differs (REBUILD=0)
#   GATE_SUITES=a,b    narrow the gate to these suites (debugging only)
#
# Exit: 0 green (or skipped), 1 red / wrong image / missing image.
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${1:?usage: night-gate.sh <image> <checkout-commit> <ui-label>}"
WANT_COMMIT="${2:?missing checkout commit}"
UI="${3:-the previous build}"
NIGHT_HOUR="${NIGHT_HOUR:-03:00}"

if [ "$NIGHT_HOUR" = "skip" ]; then
  echo "   NIGHT_HOUR=skip — night gate SKIPPED by the operator"
  exit 0
fi

docker image inspect "$IMAGE" >/dev/null 2>&1 || {
  echo "ERROR: $IMAGE not found — the build step must produce it (or set GATE_IMAGE)"; exit 1; }

# The gate is only worth its minute if it ran on THIS checkout's build: the
# Dockerfile stamps the commit into /app/dist/BUILD_COMMIT at build time.
IMG_COMMIT="$(timeout 60 docker run --rm --entrypoint sh "$IMAGE" -c 'cat /app/dist/BUILD_COMMIT 2>/dev/null' 2>/dev/null | tr -d '[:space:]')"
if [ "${GATE_ALLOW_STALE:-0}" = "1" ]; then
  echo "   GATE_ALLOW_STALE=1 — image BUILD_COMMIT ${IMG_COMMIT:-unknown} (checkout $WANT_COMMIT)"
elif [ "$IMG_COMMIT" != "$WANT_COMMIT" ]; then
  echo "ERROR: $IMAGE was built from ${IMG_COMMIT:-unknown}, this checkout is $WANT_COMMIT"
  echo "       the gate would test the wrong build — read the build output above"
  exit 1
else
  echo "   image $IMAGE (BUILD_COMMIT $IMG_COMMIT), hour $NIGHT_HOUR Yangon"
fi

SUITE_ARGS=()
if [ -n "${GATE_SUITES:-}" ]; then
  SUITE_ARGS=(--suites "$GATE_SUITES")
  echo "   GATE_SUITES=$GATE_SUITES — narrowed gate (debugging only)"
fi

if timeout 900 docker run --rm --network none \
    -v "$DIR/backend/src:/app/src:ro" \
    -v "$DIR/backend/test:/app/test:ro" \
    -v "$DIR/backend/tsconfig.json:/app/tsconfig.json:ro" \
    -v "$DIR/frontend/src:/fe/src:ro" \
    -e CAR_PANEL_PATH=/fe/src/components/CarPanel.tsx \
    -e FE_SRC=/fe/src \
    -w /app "$IMAGE" \
    sh -c 'node test/run-hours.js "$@"' sh ${SUITE_ARGS[@]+"${SUITE_ARGS[@]}"} --hours "$NIGHT_HOUR"; then
  echo "   OK — suite green at $NIGHT_HOUR Yangon"
else
  echo ""
  echo "DEPLOY ABORTED — the suite is RED at $NIGHT_HOUR Yangon."
  echo "Pin the clock in that test (backend/test/fake-clock.js) or fix the code, then deploy again."
  echo "Nothing was swapped: $UI still serves the previous build."
  exit 1
fi
