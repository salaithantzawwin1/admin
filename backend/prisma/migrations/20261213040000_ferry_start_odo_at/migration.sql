-- When the ferry departure reading actually arrived. Existing rows fall back
-- to startedAt, which is what the gaps page used before this column existed.
ALTER TABLE "ferry_trips" ADD COLUMN "startOdoAt" TIMESTAMP(3);

UPDATE "ferry_trips" SET "startOdoAt" = "startedAt" WHERE "startOdoKm" IS NOT NULL;
