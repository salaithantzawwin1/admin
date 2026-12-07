#!/bin/bash
# Run on 192.168.100.117 — stage-by-stage real-bot E2E for the whole car flow
# (testing stack).
#
#   Car Request → Approved → Assign Car/Driver → Noted → Ready (kilo photo +
#   number) → Requester Delay (⏰) → Back at Office (kilo photo + number)
#
# ONE Telegram account plays both parts: the chat is linked to the requester
# (User.telegramChatId) and to a Driver row (Driver.telegramChatId) — different
# tables, so nothing clashes. Admin steps go through the testing backend's API;
# the driver/requester card taps and the two dashboard photos are fed into the
# real TelegramService router (Nest DI, production bot token), so every message
# in the chat is the one the app really sends.
#
#   TG_CHAT=<your telegram chat id> bash scripts/server/verify-car-fullflow-realbot.sh
#
# The bot token is read from production Settings → Telegram and handed to the
# container through a temp env file — never on the command line, never printed.
# E2E_CONTAINER selects the container (default ams-test-backend-1);
# REQUESTER_USERNAME picks the requester (default employee1 on the testing seed).
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CONTAINER=${E2E_CONTAINER:-ams-test-backend-1}
: "${TG_CHAT:?set TG_CHAT=<telegram chat id that should receive the cards>}"

TOKEN=${TG_TOKEN:-$(docker exec ams-db-1 psql -U ams -d ams -tAc \
  "SELECT value FROM system_settings WHERE key='telegram.bot_token'" | tr -d '\r\n')}
if [ -z "$TOKEN" ]; then
  echo "No bot token in ams-db-1 settings — set one in Settings → Telegram, or pass TG_TOKEN" >&2
  exit 3
fi

ENVFILE=$(mktemp)
trap 'rm -f "$ENVFILE"' EXIT
chmod 600 "$ENVFILE"
printf 'TG_TOKEN=%s\nTG_CHAT=%s\nAMS_E2E_CONFIRM=yes\n' "$TOKEN" "$TG_CHAT" > "$ENVFILE"

docker cp "$ROOT/scripts/server/verify-car-fullflow-realbot.js" "$CONTAINER:/tmp/verify-car-fullflow-realbot.js" >/dev/null
docker cp "$ENVFILE" "$CONTAINER:/tmp/tg-e2e.env" >/dev/null

docker exec "$CONTAINER" sh -c '
  cd /app || exit 1
  set -a; . /tmp/tg-e2e.env; set +a
  node /tmp/verify-car-fullflow-realbot.js
  rc=$?
  rm -f /tmp/tg-e2e.env /tmp/verify-car-fullflow-realbot.js
  exit $rc
'
