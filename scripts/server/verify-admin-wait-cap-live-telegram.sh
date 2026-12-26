#!/usr/bin/env bash
# Repeatable Admin wait-cap live-bot E2E for the Phase 6 Telegram Admin approval card on the :8030 testing stack.
# Uses only ams-test-backend-1 (guarded below); production :80 is never touched.
# Checks: requester tap over the 120-min cap rejected + Admin bell + live Admin wait-cap card
# (HTML/doc number/+15/+30/+60 buttons) -> wrong-chat tap refused -> Admin +30 tap ->
# live reason prompt -> reason text extends wait by 30 min (150 total) + one
# CAR_REQUESTER_WAIT_ADMIN_EXTENDED audit + live confirmation -> /cancel aborts with no
# extra extension/audit -> live messages deleted, temp rows cleaned and baseline restored.
# Run from the server repo root: bash scripts/server/verify-admin-wait-cap-live-telegram.sh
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
  docker exec "$CONTAINER" rm -f /tmp/verify-admin-wait-cap-live.js >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker cp "$ROOT/scripts/server/verify-admin-wait-cap-live-telegram.js" "$CONTAINER:/tmp/verify-admin-wait-cap-live.js" >/dev/null

docker exec \
  -e AMS_E2E_CONFIRM=yes \
  -e TG_CHAT="$CHAT" \
  "$CONTAINER" sh -c '
    cd /app || exit 1
    NODE_PATH=/app/node_modules node /tmp/verify-admin-wait-cap-live.js
  '
