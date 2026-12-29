-- Plan §24.7 item 3 — Admin Telegram message retention tracker.
-- Tracks only bot-sent Admin mirrors/digests; in-app notifications and audit
-- logs are untouched. INFO / DIGEST rows get deleteAfterAt; ACTION rows stay
-- without one by default (keep until resolved, optional cap via Settings).
CREATE TABLE IF NOT EXISTS "telegram_tracked_messages" (
  "id" UUID NOT NULL,
  "chatId" TEXT NOT NULL,
  "messageId" INTEGER NOT NULL,
  "userId" UUID,
  "category" TEXT NOT NULL,
  "notificationType" TEXT,
  "ttlMinutes" INTEGER,
  "deleteAfterAt" TIMESTAMP(3),
  "cleanupStatus" TEXT,
  "cleanupAttemptedAt" TIMESTAMP(3),
  "deletedAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "telegram_tracked_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "telegram_tracked_messages_chatId_messageId_key"
  ON "telegram_tracked_messages" ("chatId", "messageId");

CREATE INDEX IF NOT EXISTS "telegram_tracked_messages_category_cleanupStatus_deleteAfterAt_idx"
  ON "telegram_tracked_messages" ("category", "cleanupStatus", "deleteAfterAt");

CREATE INDEX IF NOT EXISTS "telegram_tracked_messages_cleanupStatus_cleanupAttemptedAt_idx"
  ON "telegram_tracked_messages" ("cleanupStatus", "cleanupAttemptedAt");
