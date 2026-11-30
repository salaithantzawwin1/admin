#!/usr/bin/env bash
# =============================================================
# AMS — uploads backup (production volume "ams_uploads_data")
#
# Same conventions as scripts/server/backup-db.sh:
#   - timestamped archive in /opt/admin/backups/
#   - gzip-compressed tar of the whole uploads volume
#   - integrity check (archive must list, and must not be empty)
#   - retention window (KEEP_DAYS, default 14) with automatic pruning
#   - one line per run appended to backups/backup.log by cron
#
#   bash scripts/server/backup-uploads.sh        # one run (cron uses this)
#   KEEP_DAYS=30 bash scripts/server/backup-uploads.sh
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

echo "[$(date '+%F %T')] uploads backup start → $TARGET"

# tar the named docker volume through a throwaway container; run as the
# invoking user so the archive (and its temp file) stay owned by glgadmin.
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$VOLUME":/data:ro \
  -v "$BACKUP_DIR":/backup \
  alpine:latest \
  tar czf "/backup/$(basename "$TARGET").tmp" -C /data .

mv "$TARGET.tmp" "$TARGET"

# integrity check: the archive must list cleanly and contain at least one entry
if tar -tzf "$TARGET" >/dev/null 2>&1 && [ "$(tar -tzf "$TARGET" | wc -l)" -gt 0 ]; then
  FILES="$(tar -tzf "$TARGET" | grep -vc '/$' || true)"
  SIZE="$(du -h "$TARGET" | cut -f1)"
  echo "[$(date '+%F %T')] uploads backup OK ($FILES files, $SIZE)"
else
  echo "[$(date '+%F %T')] ERROR: uploads archive unreadable or empty — removing $TARGET"
  rm -f "$TARGET"
  exit 1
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
