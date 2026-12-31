#!/usr/bin/env bash
# =============================================================
# AMS — watchdog: if a stack's API stops answering, bring it back.
#
# Why: on 2026-12-01 the desk described the server as "idle / no network" while
# it was actually serving fine — but nothing on the box notices when a container
# really does die (a crashed backend, a full /tmp, an OOM kill). This runs from
# cron every 2 minutes, probes each stack's own /api/health, and restarts only
# that stack's containers when the probe fails twice with a 10-minute cooldown.
#
# Install (as glgadmin, no root needed):
#   crontab -l | grep -v 'scripts/server/watchdog.sh' | \
#     { cat; echo '*/2 * * * * /opt/admin/scripts/server/watchdog.sh'; } | crontab -
#
# Usage:
#   bash scripts/server/watchdog.sh            # one pass, both stacks
#   REPO=/opt/admin bash scripts/server/watchdog.sh
# Log: ~/watchdog.log (last 2000 lines kept)
# =============================================================
set -uo pipefail

REPO="${REPO:-/opt/admin}"
LOG="${WATCHDOG_LOG:-$HOME/watchdog.log}"
STATE="${WATCHDOG_STATE:-$HOME/.watchdog-last}"
COOLDOWN=600
LOCK_DIR="${AMS_DEPLOY_LOCK_DIR:-/tmp}"

probe() { curl -fsS -m 5 "$1" >/dev/null 2>&1; }
say() { printf '%s %s\n' "$(date -Is)" "$*" >>"$LOG"; }

compose_for() {
  case "$1" in
    prod) echo "docker compose -f $REPO/compose.yaml -f $REPO/compose.prod.yaml --env-file $REPO/.env.prod" ;;
    test) echo "docker compose -f $REPO/compose.yaml -f $REPO/compose.test.yaml --env-file $REPO/.env.test" ;;
  esac
}

heal() {
  local name="$1" url="$2"
  local lock="$LOCK_DIR/ams-deploy-$name.lock"
  (
    # Shared with deploy-prod.sh / deploy-testing.sh. Do not probe/restart a
    # stack while its deploy holds the lock: compose briefly stops containers
    # during recreate, and a watchdog restart in that gap races `up -d`.
    if ! flock -n 9; then
      say "$name deploy or watchdog operation in progress — watchdog skip"
      exit 0
    fi

    probe "$url" && exit 0

    local now last=0
    now=$(date +%s)
    # a restart takes a few seconds; a second probe after it catches a real outage
    sleep 5
    probe "$url" && exit 0
    [ -f "$STATE.$name" ] && last=$(cat "$STATE.$name" 2>/dev/null || echo 0)
    if [ $((now - last)) -lt "$COOLDOWN" ]; then
      say "$name still down — restart suppressed (${COOLDOWN}s cooldown)"
      exit 1
    fi

    echo "$now" >"$STATE.$name"
    say "$name health failed → restarting ($name stack)"
    local cmd
    cmd=$(compose_for "$name")
    (cd "$REPO" && $cmd restart backend frontend >>"$LOG" 2>&1)
    sleep 10
    if probe "$url"; then
      # the cooldown only exists to stop a crash loop from being restarted every
      # 2 minutes; once a restart actually held, the next outage is a new event
      rm -f "$STATE.$name"
      say "$name recovered"
      exit 0
    else
      say "$name STILL DOWN after restart — needs a human"
      exit 1
    fi
  ) 9>>"$lock"
}

rc=0
heal prod "http://127.0.0.1/api/health" || rc=1
heal test "http://127.0.0.1:8030/api/health" || rc=1

if [ -f "$LOG" ]; then
  tail -n 2000 "$LOG" >"$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

# non-zero when a stack was still down at the end — cron mail / a human notices
exit $rc
