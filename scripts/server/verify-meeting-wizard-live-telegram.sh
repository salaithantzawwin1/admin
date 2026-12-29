#!/bin/bash
# Live Telegram E2E for the /meeting wizard on the :8030 testing stack.
# Uses only ams-test-backend-1 (guarded below); production :80 is never touched.
# Test request rows, sequence counter and Telegram messages are cleaned in finally.
# Run from the server repo root: bash scripts/server/verify-meeting-wizard-live-telegram.sh
# Optional: TG_CHAT=<numeric chat id> (default 1501493695, bound to employee1).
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

docker cp "$ROOT/scripts/server/verify-meeting-wizard-live-telegram.js" "$CONTAINER:/tmp/verify-meeting-wizard-live-telegram.js" >/dev/null
docker cp "$ENVFILE" "$CONTAINER:/tmp/meeting-wizard.env" >/dev/null

docker exec "$CONTAINER" sh -c '
  cd /app || exit 1
  set -a; . /tmp/meeting-wizard.env; set +a
  NODE_PATH=/app/node_modules node /tmp/verify-meeting-wizard-live-telegram.js
  rc=$?
  rm -f /tmp/meeting-wizard.env /tmp/verify-meeting-wizard-live-telegram.js
  exit $rc
'
