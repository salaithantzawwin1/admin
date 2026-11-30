#!/usr/bin/env bash
# =============================================================
# AMS — uploads backup (production volume "ams_uploads_data")
#
# Same conventions as scripts/server/backup-db.sh:
#   - timestamped archive in /opt/admin/backups/
#   - gzip-compressed tar of the whole uploads volume
#   - integrity check (archive must list, and must contain files)
#   - retention window (KEEP_DAYS, default 14) with automatic pruning
#   - one line per run appended to backups/backup.log by cron
#
# An archive with 0 files is a FAILED job (exit 1): a backup that protects
# nothing must never look like a success. ALLOW_EMPTY=1 accepts it instead.
#
#   bash scripts/server/backup-uploads.sh        # one run (cron uses this)
#   KEEP_DAYS=30 bash scripts/server/backup-uploads.sh
#   ALLOW_EMPTY=1 bash scripts/server/backup-uploads.sh     # 0 files is fine
#
# Cron (2026-11-30):  10 20 * * *   (20:10 UTC = 03:00 Asia/Yangon)
#   — runs 10 min after the DB backup so the two jobs never overlap.
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"

VOLUME="${UPLOADS_VOLUME:-ams_uploads_data}"
KEEP_DAYS="${KEEP_DAYS:-14}"
case "$KEEP_DAYS" in
  '' | *[!0-9]*) echo "ERROR: KEEP_DAYS must be a whole number of days (got '$KEEP_DAYS')"; exit 1 ;;
esac
[ "$KEEP_DAYS" -ge 1 ] || { echo "ERROR: KEEP_DAYS must be at least 1"; exit 1; }

BACKUP_DIR="${BACKUP_DIR:-$DIR/backups}"
mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y-%m-%d_%H%M%S)"
TARGET="$BACKUP_DIR/ams-uploads_$STAMP.tgz"
TMP="$TARGET.tmp"

echo "[$(date '+%F %T')] uploads backup start → $TARGET"

# A wrong volume name is worse than no backup at all: `docker run -v name:/data`
# CREATES a missing volume on the spot, so a typo would "succeed" with an
# archive of nothing. Refuse to run unless the volume really exists.
if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: docker volume '$VOLUME' does not exist — refusing to run (docker would create it empty and the archive would protect nothing)"
  exit 1
fi

# a killed or failed run must never leave a half-written .tmp in the backups dir.
cleanup() { rm -f "$TMP"; }
trap cleanup EXIT

# tar the named docker volume through a throwaway container. The backend writes
# uploads as root with mode 0600, so the tar has to run as root to read them
# (as $(id -u) every real upload came back "Permission denied"). It writes to
# STDOUT and the host shell does the redirection, which keeps the archive file
# itself owned by glgadmin.
if ! docker run --rm \
     --user 0:0 \
     -v "$VOLUME":/data:ro \
     alpine:latest \
     tar czf - -C /data . > "$TMP"; then
  echo "[$(date '+%F %T')] ERROR: tar of volume '$VOLUME' failed; no archive written"
  exit 1
fi

mv "$TMP" "$TARGET"

# integrity check: the archive must list cleanly
if ! tar -tzf "$TARGET" >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: uploads archive unreadable — removing $TARGET"
  rm -f "$TARGET"
  exit 1
fi

FILES="$(tar -tzf "$TARGET" | grep -vc '/$' || true)"
SIZE="$(du -h "$TARGET" | cut -f1)"

# An empty volume still yields a valid archive (just "./"), which used to be
# reported as "backup OK (0 files)". A backup that protects nothing is a failed
# job, not a success: warn, drop the archive that holds nothing, exit non-zero.
if [ "$FILES" -eq 0 ]; then
  echo "[$(date '+%F %T')] WARNING: volume '$VOLUME' holds 0 files — the archive is empty ($SIZE), nothing was protected"
  if [ "${ALLOW_EMPTY:-0}" = "1" ]; then
    echo "[$(date '+%F %T')]          ALLOW_EMPTY=1 — keeping the empty archive and exiting 0"
  else
    echo "[$(date '+%F %T')] ERROR: uploads backup FAILED — 0 files backed up (set ALLOW_EMPTY=1 to accept an empty volume)"
    rm -f "$TARGET"
    exit 1
  fi
else
  echo "[$(date '+%F %T')] uploads backup OK ($FILES files, $SIZE)"
fi

# retention: keep the newest KEEP_DAYS archives, delete the rest.
# Order by the timestamp IN THE FILENAME (ams-uploads_YYYY-MM-DD_HHMMSS.tgz is
# lexically chronological) — not by mtime: a copied/restored archive keeps an
# old name but a fresh mtime, and `ls -t` would then prune the wrong files.
# An archive left behind by a root run cannot be deleted by glgadmin: warn
# about that one instead of aborting the night's backup on it.
while read -r old; do
  if rm -f "$old" 2>/dev/null; then
    echo "[$(date '+%F %T')] retention: deleted $old"
  else
    echo "[$(date '+%F %T')] WARNING: retention could not delete $old — root-owned or not writable"
  fi
done < <(ls -1 "$BACKUP_DIR"/ams-uploads_*.tgz 2>/dev/null | sort | head -n -"$KEEP_DAYS")

echo "[$(date '+%F %T')] uploads backup done"
