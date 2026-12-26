-- Phase 4-5: waiting replacement status and issue fields on the active assignment.
ALTER TYPE "TripStatus" ADD VALUE IF NOT EXISTS 'WAITING_REPLACEMENT';

ALTER TABLE "car_assignments"
  ADD COLUMN IF NOT EXISTS "issueReportedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "issueReason" TEXT,
  ADD COLUMN IF NOT EXISTS "issueLocation" TEXT;
