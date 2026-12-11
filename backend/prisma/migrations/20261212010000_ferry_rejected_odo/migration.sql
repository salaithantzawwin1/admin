-- A refused ferry reading stays on the row: the number the driver sent, why it
-- was not used, when it arrived, and whether a good reading followed.
ALTER TABLE "ferry_trips"
  ADD COLUMN "rejectedOdoStage" TEXT,
  ADD COLUMN "rejectedOdoKm" INTEGER,
  ADD COLUMN "rejectedOdoReason" TEXT,
  ADD COLUMN "rejectedOdoAt" TIMESTAMP(3),
  ADD COLUMN "rejectedOdoResolvedAt" TIMESTAMP(3);
