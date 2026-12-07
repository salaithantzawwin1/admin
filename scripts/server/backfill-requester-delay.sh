#!/bin/bash
# Restore requesterDelay* on trips whose report the old code wiped at close,
# reading the values back from the CAR_REQUESTER_DELAY_REPORTED audit rows.
#
#   bash scripts/server/backfill-requester-delay.sh          # dry run (default)
#   APPLY=1 bash scripts/server/backfill-requester-delay.sh  # write
#
# The script runs inside the backend container (Prisma client + DATABASE_URL
# live there) and touches only assignments whose requesterDelayUntil is still
# NULL. Container: BACKEND_CONTAINER (default ams-backend-1 — point it at
# ams-test-backend-1 to rehearse on the testing stack).
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CONTAINER=${BACKEND_CONTAINER:-ams-backend-1}

docker cp "$ROOT/scripts/server/backfill-requester-delay.js" "$CONTAINER:/app/backfill-requester-delay.js" >/dev/null
docker exec -e APPLY="${APPLY:-0}" "$CONTAINER" node /app/backfill-requester-delay.js
rc=$?
docker exec "$CONTAINER" rm -f /app/backfill-requester-delay.js >/dev/null 2>&1 || true
exit $rc
