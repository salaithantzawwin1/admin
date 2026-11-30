#!/usr/bin/env bash
# =============================================================
# AMS — PostgreSQL backup (spec v1.2 §50 "scheduled pg_dump")
#
# Dumps the PRODUCTION database (project "ams") inside the db container,
# gzip-compressed, with a retention window. Backups are the last line of
# defence for the append-only audit chain.
#
#   bash scripts/server/backup-db.sh          # one run (cron uses this)
#   KEEP_DAYS=30 bash scripts/server/backup-db.sh
#   ALLOW_EMPTY=1 bash scripts/server/backup-db.sh   # 0 tables is fine
#
# A dump that protects nothing is a FAILED job, not an "OK": a pg_dump that
# exits non-zero, an empty output, a truncated gzip, a missing complete-marker
# and a dump that holds no tables all exit 1 and leave no archive behind.
#
# Cron (2026-10-19):  30 2 * * *
#   → 02:30 Asia/Yangon daily; logs + status written to /opt/admin/backups/
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"

ENV_FILE=".env.prod"
[ -f "$ENV_FILE" ] || { echo "ERROR: $ENV_FILE missing"; exit 1; }
# shellcheck disable=SC1090
set -a; . "./$ENV_FILE"; set +a

KEEP_DAYS="${KEEP_DAYS:-14}"
case "$KEEP_DAYS" in
  '' | *[!0-9]*) echo "ERROR: KEEP_DAYS must be a whole number of days (got '$KEEP_DAYS')"; exit 1 ;;
esac
[ "$KEEP_DAYS" -ge 1 ] || { echo "ERROR: KEEP_DAYS must be at least 1"; exit 1; }

BACKUP_DIR="${BACKUP_DIR:-$DIR/backups}"
mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y-%m-%d_%H%M%S)"
TARGET="$BACKUP_DIR/ams-prod_$STAMP.sql.gz"
TMP="$TARGET.tmp"

# a killed or failed run must never leave a half-written .tmp in the backups dir.
cleanup() { rm -f "$TMP"; }
trap cleanup EXIT

echo "[$(date '+%F %T')] backup start → $TARGET"

# pg_dump INSIDE the db container — credentials never leave the container env;
# write to a temp file then move, so a killed run never leaves a .gz that
# looks complete but is truncated. A failing pg_dump (container down, wrong
# database) used to die under `set -e` with no message at all and leave the
# partial .tmp behind, so say what broke and exit 1.
if ! docker exec ams-db-1 pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner \
     | gzip > "$TMP"; then
  echo "[$(date '+%F %T')] ERROR: pg_dump failed — container 'ams-db-1', database '$POSTGRES_DB'; no dump written"
  exit 1
fi

if [ ! -s "$TMP" ]; then
  echo "[$(date '+%F %T')] ERROR: pg_dump produced no output — no dump written"
  exit 1
fi

mv "$TMP" "$TARGET"

# integrity: the gzip stream must decode cleanly ...
if ! gzip -t "$TARGET" 2>/dev/null; then
  echo "[$(date '+%F %T')] ERROR: dump is corrupt or truncated (gzip -t failed) — removing $TARGET"
  rm -f "$TARGET"
  exit 1
fi

# ... and must end with the complete-dump marker pg_dump writes near the end
# (PG 16 then writes a "\unrestrict …" line and a blank line, so the marker is
# checked over the tail, not the literal last line).
if ! gzip -cd "$TARGET" | tail -10 | grep -q "PostgreSQL database dump complete"; then
  echo "[$(date '+%F %T')] ERROR: dump is incomplete (no 'PostgreSQL database dump complete' marker) — removing $TARGET"
  rm -f "$TARGET"
  exit 1
fi

# A dump of the wrong/empty database is still a valid gzip stream with the
# complete marker at the end, which is how an AMS dump holding nothing used to
# be reported as "backup OK". Count the tables it actually carries.
TABLES="$(gzip -cd "$TARGET" | grep -c '^CREATE TABLE' || true)"
SIZE="$(du -h "$TARGET" | cut -f1)"

if [ "$TABLES" -eq 0 ]; then
  echo "[$(date '+%F %T')] WARNING: dump holds no tables (0 CREATE TABLE, $SIZE) — it protects nothing"
  if [ "${ALLOW_EMPTY:-0}" = "1" ]; then
    echo "[$(date '+%F %T')]          ALLOW_EMPTY=1 — keeping the table-less dump and exiting 0"
  else
    echo "[$(date '+%F %T')] ERROR: database backup FAILED — 0 tables dumped (set ALLOW_EMPTY=1 to accept an empty database)"
    rm -f "$TARGET"
    exit 1
  fi
else
  echo "[$(date '+%F %T')] backup OK ($TABLES tables, $SIZE)"
fi

# retention: keep the newest KEEP_DAYS dumps, delete the rest.
# Order by the timestamp IN THE FILENAME (ams-prod_YYYY-MM-DD_HHMMSS.sql.gz is
# lexically chronological) -- not by mtime: a copied/restored dump keeps an
# old name but a fresh mtime, and `ls -t` would then prune the wrong files.
# A dump left behind by a root run cannot be deleted by glgadmin: warn about
# that one instead of aborting the night's backup on it.
while read -r old; do
  if rm -f "$old" 2>/dev/null; then
    echo "[$(date '+%F %T')] retention: deleted $old"
  else
    echo "[$(date '+%F %T')] WARNING: retention could not delete $old — root-owned or not writable; remove it from an elevated shell"
  fi
done < <(ls -1 "$BACKUP_DIR"/ams-prod_*.sql.gz 2>/dev/null | sort | head -n -"$KEEP_DAYS")

echo "[$(date '+%F %T')] backup done"
