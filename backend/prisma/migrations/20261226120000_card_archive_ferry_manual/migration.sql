-- Plan §16.4 bot prompt archive table + B-F5 ferry manual-entry flag.
-- Additive only: safe to run on :8030 before production sign-off.

ALTER TABLE "ferry_trips" ADD COLUMN IF NOT EXISTS "isManual" BOOLEAN NOT NULL DEFAULT false;

UPDATE "ferry_trips"
SET "isManual" = true
WHERE "isManual" = false
  AND "correctionNote" LIKE 'Manual entry:%';

CREATE TABLE IF NOT EXISTS "car_bot_prompt_archive" (
  "id" UUID NOT NULL,
  "chatId" TEXT NOT NULL,
  "messageId" INTEGER NOT NULL,
  "assignmentId" UUID,
  "legStage" TEXT,
  "role" TEXT NOT NULL,
  "state" TEXT,
  "archivedVia" TEXT,
  "note" TEXT,
  "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "car_bot_prompt_archive_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "car_bot_prompt_archive_chatId_messageId_role_key"
  ON "car_bot_prompt_archive" ("chatId", "messageId", "role");

CREATE INDEX IF NOT EXISTS "car_bot_prompt_archive_assignmentId_legStage_idx"
  ON "car_bot_prompt_archive" ("assignmentId", "legStage");
