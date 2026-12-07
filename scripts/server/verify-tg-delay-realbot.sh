#!/bin/bash
# Run on 192.168.100.117 — real-bot E2E for the requester's ⏰ delay buttons
# (testing stack).
#
# The testing stack has no bot token, so its poll loop never starts; the
# production bot is the only live one. This runs the TESTING build's compiled
# services against the TEST database and feeds updates into the real
# TelegramService router, so the cards really arrive in Telegram — while the
# production database is never touched.
#
# It links two test users to $TG_CHAT, creates one CAR-E2E trip, feeds the Ready
# card and the ⏰ 15 / ⏰ 30 taps through the router, and removes all of it
# afterwards. Run it after every change to the delay flow (with the testing
# stack deployed):
#
#   TG_CHAT=<your telegram chat id> bash scripts/server/verify-tg-delay-realbot.sh
#
# The bot token is read from production Settings → Telegram (system_settings) and
# handed to the container through a temp env file — never on the command line and
# never printed. Override with TG_TOKEN=... for another bot. E2E_CONTAINER
# selects the container (default ams-test-backend-1).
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

docker cp "$ROOT/scripts/server/verify-tg-delay-realbot.js" "$CONTAINER:/tmp/verify-tg-delay-realbot.js" >/dev/null
docker cp "$ENVFILE" "$CONTAINER:/tmp/tg-e2e.env" >/dev/null

docker exec "$CONTAINER" sh -c '
  cd /app || exit 1
  set -a; . /tmp/tg-e2e.env; set +a
  node /tmp/verify-tg-delay-realbot.js
  rc=$?
  rm -f /tmp/tg-e2e.env /tmp/verify-tg-delay-realbot.js
  exit $rc
'
