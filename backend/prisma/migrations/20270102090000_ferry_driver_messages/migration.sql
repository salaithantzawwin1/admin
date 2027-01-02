-- 🚐 Ferry Telegram chat cleanup tracker (START/END/cancel/late-photo).
-- Tracks only Telegram chat bubbles for a driver chat; stored odometer photos
-- and audit rows are untouched.
CREATE TABLE IF NOT EXISTS "ferry_driver_messages" (
  "id" UUID NOT NULL,
  "role" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'BOT',
  "chatId" TEXT NOT NULL,
  "messageId" INTEGER NOT NULL,
  "state" TEXT,
  "cleanupStatus" TEXT,
  "cleanupAttemptedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  "lastError" TEXT,
  CONSTRAINT "ferry_driver_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ferry_driver_messages_chatId_messageId_role_key"
  ON "ferry_driver_messages" ("chatId", "messageId", "role");

CREATE INDEX IF NOT EXISTS "ferry_driver_messages_chatId_cleanupStatus_idx"
  ON "ferry_driver_messages" ("chatId", "cleanupStatus");
