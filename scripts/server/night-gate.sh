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
#   GATE_REQUIRE_DB=1  fail closed for announcement-mine-db (default on a
#                      full run; a narrowed GATE_SUITES run stays lenient)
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

# Real-database suites (announcement-mine-db) need a Postgres reachable from
# the gate container: run-all runs inside --network none, so spin up a
# throwaway postgres:16-alpine on a private network and pass TEST_PG_URL.
# The suite creates/drops its own throwaway database on it.
#
# FAIL CLOSED on a full run (the deploy path): if the gate Postgres cannot
# start, or the suite would skip, ABORT. A skipped announcement-mine-db once
# passed the gate while the raw page queries were broken against real
# Postgres (the 2026-12-13 Testing 500), so a green gate must mean the
# queries actually ran. A narrowed GATE_SUITES debug run stays lenient
# (warning + skip) unless GATE_REQUIRE_DB=1 is set explicitly; set
# GATE_REQUIRE_DB=0 to opt a full run out (recorded in the log).
GATE_PG=""
GATE_NET=""
REQUIRE_DB=0
if [ -z "${GATE_SUITES:-}" ]; then
  REQUIRE_DB=1
fi
if [ "${GATE_REQUIRE_DB:-}" = "1" ]; then
  REQUIRE_DB=1
elif [ "${GATE_REQUIRE_DB:-}" = "0" ]; then
  REQUIRE_DB=0
  echo "   GATE_REQUIRE_DB=0 — announcement-mine-db is NOT required this run (opt-out recorded)"
fi
if [ -z "${GATE_SUITES:-}" ] || printf '%s' "$GATE_SUITES" | grep -q 'announcement-mine-db'; then
  GATE_PG="ams-gate-pg-$$"
  GATE_NET="ams-test_default"
  PG_UP=0
  if docker run -d --name "$GATE_PG" --network "$GATE_NET" \
          -e POSTGRES_USER=ams -e POSTGRES_PASSWORD=gatepw -e POSTGRES_DB=postgres \
          postgres:16-alpine >/dev/null 2>&1; then
    for _ in $(seq 1 30); do
      if docker exec "$GATE_PG" pg_isready -U ams >/dev/null 2>&1; then
        PG_UP=1
        break
      fi
      sleep 1
    done
  fi
  if [ "$PG_UP" = "1" ]; then
    echo "   gate postgres $GATE_PG up on $GATE_NET (REQUIRED=$REQUIRE_DB)"
  elif [ "$REQUIRE_DB" = "1" ]; then
    echo "ERROR: gate Postgres did not start — announcement-mine-db is REQUIRED on a full run."
    echo "       Aborting fail-closed: a skipped real-database suite must not gate a deploy green."
    echo "       Fix docker/postgres on this host, or set GATE_REQUIRE_DB=0 to opt out explicitly."
    docker rm -f "$GATE_PG" >/dev/null 2>&1 || true
  [ -n "$GATE_NET" ] && [ "$GATE_NET" != "ams-test_default" ] && docker network rm "$GATE_NET" >/dev/null 2>&1 || true
    exit 1
  else
    echo "   WARNING: could not start gate postgres — announcement-mine-db will SKIP (not required this run)"
    docker rm -f "$GATE_PG" >/dev/null 2>&1 || true
  [ -n "$GATE_NET" ] && [ "$GATE_NET" != "ams-test_default" ] && docker network rm "$GATE_NET" >/dev/null 2>&1 || true
    GATE_PG=""; GATE_NET=""
  fi
fi
cleanup_gate_pg() {
  [ -n "$GATE_PG" ] && docker rm -f "$GATE_PG" >/dev/null 2>&1 || true
  [ -n "$GATE_NET" ] && [ "$GATE_NET" != "ams-test_default" ] && docker network rm "$GATE_NET" >/dev/null 2>&1 || true
}
trap cleanup_gate_pg EXIT

SUITE_ARGS=()
if [ -n "${GATE_SUITES:-}" ]; then
  SUITE_ARGS=(--suites "$GATE_SUITES")
  echo "   GATE_SUITES=$GATE_SUITES — narrowed gate (debugging only)"
fi

GATE_NETWORK_ARGS=(--network none)
GATE_ENV_ARGS=()
if [ -n "$GATE_PG" ]; then
  GATE_NETWORK_ARGS=(--network "$GATE_NET")
  GATE_ENV_ARGS=(-e "TEST_PG_URL=postgresql://ams:gatepw@$GATE_PG:5432/ams_test_gate")
fi

GATE_LOG="$(mktemp)"
PHASE1_LOG="$(mktemp)"
trap 'cleanup_gate_pg; rm -f "$GATE_LOG" "$PHASE1_LOG"' EXIT

MINE_DB_ENV=(-e MINE_DB_REQUIRED=0)
if [ "$REQUIRE_DB" = "1" ]; then
  MINE_DB_ENV=(-e MINE_DB_REQUIRED=1)
fi

if timeout 900 docker run --rm "${GATE_NETWORK_ARGS[@]}" "${GATE_ENV_ARGS[@]}" "${MINE_DB_ENV[@]}" \
    -v "$DIR/backend/src:/app/src:ro" \
    -v "$DIR/backend/test:/app/test:ro" \
    -v "$DIR/backend/tsconfig.json:/app/tsconfig.json:ro" \
    -v "$DIR/frontend/src:/fe/src:ro" \
    -v "$DIR/frontend/src:/frontend/src:ro" \
    -e CAR_PANEL_PATH=/fe/src/components/CarPanel.tsx \
    -e CLAMAV_HOST=ams-test-clamav-1 \
    -e CLAMAV_ENABLED=true \
    -e FE_SRC=/fe/src \
    -w /app "$IMAGE" \
    sh -c 'node test/run-hours.js "$@"' sh ${SUITE_ARGS[@]+"${SUITE_ARGS[@]}"} --hours "$NIGHT_HOUR" --only-verbose announcement-mine-db 2>&1 | tee "$GATE_LOG"; then
  GATE_RC=0
else
  GATE_RC=1
fi

# Fail closed, second line of defence: even if the runner reported green,
# a full (required) run whose log shows announcement-mine-db skipped or
# missing its 5 passes aborts here. The suite itself also exits 1 in
# required mode, so this catches a runner that swallows the skip.
#
# Proof binds to THIS suite's own tally, not any suite's: the gate streams
# ONLY announcement-mine-db's output (--only-verbose), and run-all prints a
# suite header line (──── announcement-mine-db.test.ts ────) immediately
# before that suite's output. So the accepted evidence is the suite tally
# inside its own block — a bare '5 passed, 0 failed' from another suite
# (announcement-list-order also has 5) proves nothing.
# The narrowed form is run-hours' own summary line, which already carries
# the suite name: "announcement-mine-db     5 passed, 0 failed".
if [ "$REQUIRE_DB" = "1" ]; then
  if grep -q 'real-DB suite not run' "$GATE_LOG" || grep -q '(skipped)' "$GATE_LOG"; then
    echo ""
    echo "DEPLOY ABORTED — announcement-mine-db SKIPPED during a full (required) run."
    echo "A skipped real-database suite must not pass the gate. Fix TEST_PG_URL / gate Postgres and deploy again."
    echo "Nothing was swapped: $UI still serves the previous build."
    exit 1
  fi
  # Bound proof: a '5 passed, 0 failed' line inside announcement-mine-db's
  # own block (header .. next suite header), or its run-hours summary line.
  PROOF_OK=0
  if grep -Eq 'announcement-mine-db[[:space:]]+5 passed, 0 failed' "$GATE_LOG"; then
    PROOF_OK=1
  else
    # Full-run form: extract this suite's block and look for its tally there.
    BLOCK="$(awk '/announcement-mine-db\.test\.ts/{inb=1} inb{print} inb && /────/{c++; if(c>1) exit}' "$GATE_LOG")"
    if printf '%s' "$BLOCK" | grep -q '5 passed, 0 failed'; then
      PROOF_OK=1
    fi
  fi
  if [ "$PROOF_OK" != "1" ]; then
    echo ""
    echo "DEPLOY ABORTED — announcement-mine-db did not report its OWN '5 passed, 0 failed' tally on a required run."
    echo "See the gate log above. Nothing was swapped: $UI still serves the previous build."
    exit 1
  fi
  echo "   proof: announcement-mine-db own tally '5 passed, 0 failed' found in gate log"
fi

# Plan §19 R3: phase1-leg-sync-consolidation is in run-all, but the full gate
# streams only announcement-mine-db. A full gate re-runs it as a targeted
# proof at the same simulated hour, with the gate Postgres and
# MINE_DB_REQUIRED=1, so a skip or missing tally cannot pass the deploy gate.
# Narrowed debug runs (GATE_SUITES set) skip this extra run.
if [ -z "${GATE_SUITES:-}" ] && [ "$GATE_RC" = "0" ]; then
  echo "== Phase 1 leg-sync consolidation suite gate =="
  if timeout 900 docker run --rm "${GATE_NETWORK_ARGS[@]}" "${GATE_ENV_ARGS[@]}" "${MINE_DB_ENV[@]}" \
      -v "$DIR/backend/src:/app/src:ro" \
      -v "$DIR/backend/test:/app/test:ro" \
      -v "$DIR/backend/tsconfig.json:/app/tsconfig.json:ro" \
      -v "$DIR/frontend/src:/fe/src:ro" \
      -v "$DIR/frontend/src:/frontend/src:ro" \
      -e CAR_PANEL_PATH=/fe/src/components/CarPanel.tsx \
      -e CLAMAV_HOST=ams-test-clamav-1 \
      -e CLAMAV_ENABLED=true \
      -e FE_SRC=/fe/src \
      -w /app "$IMAGE" \
      sh -c 'node test/run-hours.js "$@"' sh --suites phase1-leg-sync-consolidation --hours "$NIGHT_HOUR" --only-verbose phase1-leg-sync-consolidation 2>&1 | tee "$PHASE1_LOG"; then
    PHASE1_RC=0
  else
    PHASE1_RC=1
  fi
  if [ "$PHASE1_RC" != "0" ]; then
    echo ""
    echo "DEPLOY ABORTED — phase1-leg-sync-consolidation is RED at $NIGHT_HOUR Yangon."
    echo "Nothing was swapped: $UI still serves the previous build."
    exit 1
  fi
  if [ "$REQUIRE_DB" = "1" ]; then
    if grep -q 'real-DB suite not run' "$PHASE1_LOG" || grep -q '(skipped)' "$PHASE1_LOG"; then
      echo ""
      echo "DEPLOY ABORTED — phase1-leg-sync-consolidation SKIPPED during a required run."
      echo "A skipped real-database suite must not pass the gate. Fix TEST_PG_URL / gate Postgres and deploy again."
      echo "Nothing was swapped: $UI still serves the previous build."
      exit 1
    fi
    if ! grep -Eq 'phase1-leg-sync-consolidation[[:space:]]+8 passed, 0 failed' "$PHASE1_LOG"; then
      echo ""
      echo "DEPLOY ABORTED — phase1-leg-sync-consolidation did not report '8 passed, 0 failed' on a required run."
      echo "See the gate log above. Nothing was swapped: $UI still serves the previous build."
      exit 1
    fi
    echo "   proof: phase1-leg-sync-consolidation own tally '8 passed, 0 failed' found in gate log"
  fi
  echo "   OK — phase1-leg-sync-consolidation green at $NIGHT_HOUR Yangon"
fi

if [ "$GATE_RC" = "0" ]; then
  echo "   OK — suite green at $NIGHT_HOUR Yangon"
else
  echo ""
  echo "DEPLOY ABORTED — the suite is RED at $NIGHT_HOUR Yangon."
  echo "Pin the clock in that test (backend/test/fake-clock.js) or fix the code, then deploy again."
  echo "Nothing was swapped: $UI still serves the previous build."
  exit 1
fi
