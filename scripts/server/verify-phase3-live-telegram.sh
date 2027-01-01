#!/bin/bash
# Repeatable live-bot E2E for Phase 3A-D on the :8030 testing stack.
# Uses only ams-test-backend-1 (guarded below); production :80 is never touched.
# Fixtures/audit/notifications/uploads/Telegram messages are cleaned in finally;
# concurrent real user activity is preserved and reported.
# Run from the server repo root: bash scripts/server/verify-phase3-live-telegram.sh
# Optional: TG_CHAT=<numeric chat id> (default 1501493695).
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CONTAINER=ams-test-backend-1
CHAT=${TG_CHAT:-1501493695}

case "$CHAT" in *[!0-9-]*)
  echo "Refusing: TG_CHAT must be numeric" >&2
  exit 2
  ;;
esac
if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" != "true" ]; then
  echo "Refusing: test container $CONTAINER is not running" >&2
  exit 2
fi

ENVFILE=$(mktemp)
trap 'rm -f "$ENVFILE"' EXIT
chmod 600 "$ENVFILE"
printf 'AMS_E2E_CONFIRM=yes\nTG_CHAT=%s\n' "$CHAT" > "$ENVFILE"

docker cp "$ROOT/scripts/server/verify-phase3-live-telegram.js" "$CONTAINER:/tmp/verify-phase3-live-telegram.js" >/dev/null
docker cp "$ROOT/scripts/server/verify-phase3-live-odo1.jpg" "$CONTAINER:/tmp/odo1.jpg" >/dev/null
docker cp "$ROOT/scripts/server/verify-phase3-live-odo2.jpg" "$CONTAINER:/tmp/odo2.jpg" >/dev/null
docker cp "$ENVFILE" "$CONTAINER:/tmp/tg-phase3.env" >/dev/null

docker exec "$CONTAINER" sh -c '
  cd /app || exit 1
  set -a; . /tmp/tg-phase3.env; set +a
  NODE_PATH=/app/node_modules node /tmp/verify-phase3-live-telegram.js
  rc=$?
  rm -f /tmp/tg-phase3.env /tmp/verify-phase3-live-telegram.js /tmp/odo1.jpg /tmp/odo2.jpg
  exit $rc
'
