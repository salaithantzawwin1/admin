-- Requester never showed up (driver ⚠️ button on the "N min late" message).
-- Enum value only — additive, no column, no backfill.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_NO_SHOW';
