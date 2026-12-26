-- Phase 6: persist the last requester card message id so Change vehicle/driver
-- can edit the card in place after a restart (no in-memory-only tracking).
ALTER TABLE "car_assignments"
  ADD COLUMN IF NOT EXISTS "requesterCardMessageId" INTEGER;
