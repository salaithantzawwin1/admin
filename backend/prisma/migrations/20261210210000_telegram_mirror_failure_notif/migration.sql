-- Sysadmin alert when Telegram mirrors pile up rejected/network-error failures.
-- Additive only — existing notification meanings untouched.

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TELEGRAM_MIRROR_FAILURE';
