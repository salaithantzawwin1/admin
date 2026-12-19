-- ClamAV health alert: definitions are stale (>48h) or the scanner is
-- unavailable. Sent to active ADMINISTRATION and SYSTEM_ADMIN users.
-- Enum value only — additive, no column, no backfill.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CLAMAV_ALERT';
