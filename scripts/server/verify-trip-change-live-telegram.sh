#!/usr/bin/env bash
# Repeatable live-bot E2E for the Edit Trip Details driver notice + Acknowledge on the :8030 testing stack.
# Uses only ams-test-backend-1 (guarded below); production :80 is never touched.
# Checks: admin edit -> live notice + card repaint -> wrong chat refused ->
# driver Acknowledge -> audit + real message delete + tracker ACKED/DELETED ->
# Car Panel tripLog row -> second tap idempotent -> temp rows/files/Telegram
# messages cleaned and the test baseline verified.
# Run from the server repo root: bash scripts/server/verify-trip-change-live-telegram.sh
# Optional: TG_CHAT=<numeric chat id> (default 1501493695).
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CONTAINER=ams-test-backend-1
CHAT=${TG_CHAT:-1501493695}

case "$CHAT" in
  ''|*[!0-9-]*)
    echo "Refusing: TG_CHAT must be numeric" >&2
    exit 2
    ;;
esac
if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" != "true" ]; then
  echo "Refusing: test container $CONTAINER is not running" >&2
  exit 2
fi

cleanup() {
  docker exec "$CONTAINER" rm -f /tmp/verify-trip-change-live.js >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker cp "$ROOT/scripts/server/verify-trip-change-live-telegram.js" "$CONTAINER:/tmp/verify-trip-change-live.js" >/dev/null

docker exec \
  -e AMS_E2E_CONFIRM=yes \
  -e TG_CHAT="$CHAT" \
  "$CONTAINER" sh -c '
    cd /app || exit 1
    NODE_PATH=/app/node_modules node /tmp/verify-trip-change-live.js
  '
