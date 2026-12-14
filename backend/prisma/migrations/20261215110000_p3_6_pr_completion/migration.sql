-- P3-6 (Spec §17 / Req 20+25): PR completion marker + completion notification type.
-- Additive only — one new enum value and one nullable timestamp on
-- purchase_requests. Existing requests keep their status untouched; the
-- COMPLETED transition is written by code once the readiness check passes.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PR_COMPLETED';

ALTER TABLE "purchase_requests"
  ADD COLUMN "completedAt" TIMESTAMP(3);
