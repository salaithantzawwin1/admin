#!/usr/bin/env bash
# Repeatable live-bot E2E for the driver stage-order gate on the :8030 testing stack.
# Uses only ams-test-backend-1 (guarded below); production :80 is never touched.
# Checks: Ready before Noted is blocked; Noted -> Ready (photo+number) ->
# Depart -> Back at Office (photo+number) completes; temp rows/files/Telegram
# messages are cleaned and the baseline is restored.
# Run from the server repo root: bash scripts/server/verify-stage-order-live-telegram.sh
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
  docker exec "$CONTAINER" rm -f /tmp/verify-stage-order-live.js /tmp/odo1.jpg /tmp/odo2.jpg >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker cp "$ROOT/scripts/server/verify-stage-order-live-telegram.js" "$CONTAINER:/tmp/verify-stage-order-live.js" >/dev/null
docker cp "$ROOT/scripts/server/verify-stage-order-live-odo1.jpg" "$CONTAINER:/tmp/odo1.jpg" >/dev/null
docker cp "$ROOT/scripts/server/verify-stage-order-live-odo2.jpg" "$CONTAINER:/tmp/odo2.jpg" >/dev/null

docker exec \
  -e AMS_E2E_CONFIRM=yes \
  -e TG_CHAT="$CHAT" \
  "$CONTAINER" sh -c '
    cd /app || exit 1
    NODE_PATH=/app/node_modules node /tmp/verify-stage-order-live.js
  '
