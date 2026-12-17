-- Phase 4 process track (P4/P5/P7): stock-take verification time, disposal note and data wipe date on assets.
ALTER TABLE "assets"
  ADD COLUMN "lastVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "disposalNote" TEXT,
  ADD COLUMN "wipedAt" TIMESTAMP(3);
