-- One driver reminder per refused ferry reading: the stamp is written only after
-- the message actually left, so a failed send retries on the next tick.
ALTER TABLE "ferry_trips"
  ADD COLUMN "rejectedNudgeAt" TIMESTAMP(3);
