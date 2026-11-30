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
#   bash scripts/server/backup-uploads.sh        # one run (cron uses this)
#   KEEP_DAYS=30 bash scripts/server/backup-uploads.sh
#   REQUIRE_FILES=1 bash scripts/server/backup-uploads.sh   # empty volume = failure
#
# Cron (2026-11-30):  10 20 * * *   (20:10 UTC = 03:00 Asia/Yangon)
#   — runs 10 min after the DB backup so the two jobs never overlap.
# =============================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"

VOLUME="${UPLOADS_VOLUME:-ams_uploads_data}"
KEEP_DAYS="${KEEP_DAYS:-14}"
BACKUP_DIR="$DIR/backups"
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

cleanup() { rm -f "$TMP"; }
trap cleanup EXIT

# tar the named docker volume through a throwaway container; run as the
# invoking user so the archive (and its temp file) stay owned by glgadmin.
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$VOLUME":/data:ro \
  -v "$BACKUP_DIR":/backup \
  alpine:latest \
  tar czf "/backup/$(basename "$TARGET").tmp" -C /data .

mv "$TMP" "$TARGET"

# integrity check: the archive must list cleanly
if ! tar -tzf "$TARGET" >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] ERROR: uploads archive unreadable — removing $TARGET"
  rm -f "$TARGET"
  exit 1
fi

ENTRIES="$(tar -tzf "$TARGET" | wc -l)"
FILES="$(tar -tzf "$TARGET" | grep -vc '/$' || true)"
SIZE="$(du -h "$TARGET" | cut -f1)"

# A volume that holds no files still yields a valid archive (just "./"), which
# used to be reported as "backup OK". Say plainly that nothing was protected,
# and let REQUIRE_FILES=1 turn that into a failed job.
if [ "$ENTRIES" -eq 0 ] || [ "$FILES" -eq 0 ]; then
  if [ "${REQUIRE_FILES:-0}" = "1" ]; then
    echo "[$(date '+%F %T')] ERROR: volume '$VOLUME' holds 0 files — empty archive ($SIZE); failing because REQUIRE_FILES=1"
    exit 1
  fi
  echo "[$(date '+%F %T')] WARNING: volume '$VOLUME' holds 0 files — archive is empty ($SIZE), nothing was protected"
  echo "[$(date '+%F %T')]          (set REQUIRE_FILES=1 to fail the job on an empty volume)"
else
  echo "[$(date '+%F %T')] uploads backup OK ($FILES files, $SIZE)"
fi

# retention: keep the newest KEEP_DAYS archives, delete the rest.
# Order by the timestamp IN THE FILENAME (ams-uploads_YYYY-MM-DD_HHMMSS.tgz is
# lexically chronological) — not by mtime: a copied/restored archive keeps an
# old name but a fresh mtime, and `ls -t` would then prune the wrong files.
ls -1 "$BACKUP_DIR"/ams-uploads_*.tgz 2>/dev/null | head -n -"$KEEP_DAYS" | while read -r old; do
  echo "[$(date '+%F %T')] retention: deleting $old"
  rm -f "$old"
done

echo "[$(date '+%F %T')] uploads backup done"
