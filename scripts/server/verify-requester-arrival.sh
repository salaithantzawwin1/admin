#!/bin/bash
# Offline E2E for the driver's "✅ Requester ရောက်ပြီ" stamp (spec §12).
#
# Runs the TESTING stack's compiled services against the TEST database, feeds
# the ⏰ 15 tap and the ✅ tap through the real TelegramService router, and
# stubs the Bot API — no bot token, no Telegram traffic, nobody's phone rings.
# It creates one CAR-E2E trip and deletes it again.
#
#   bash scripts/server/verify-requester-arrival.sh
#
# E2E_CONTAINER selects the container (default ams-test-backend-1).
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CONTAINER=${E2E_CONTAINER:-ams-test-backend-1}

docker cp "$ROOT/scripts/server/verify-requester-arrival.js" "$CONTAINER:/tmp/verify-requester-arrival.js" >/dev/null
docker exec -e AMS_E2E_CONFIRM=yes "$CONTAINER" sh -c '
  cd /app || exit 1
  node /tmp/verify-requester-arrival.js
  rc=$?
  rm -f /tmp/verify-requester-arrival.js
  exit $rc
'
