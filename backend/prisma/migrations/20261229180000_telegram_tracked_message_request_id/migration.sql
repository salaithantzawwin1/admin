-- Plan §24.7 item 3 follow-up — link tracked Admin Telegram INFO messages to
-- their request so resolved messages (e.g. Ready to assign after assignment)
-- can be deleted before the 2h TTL without waiting for cleanup.
ALTER TABLE "telegram_tracked_messages"
  ADD COLUMN IF NOT EXISTS "requestId" UUID;

CREATE INDEX IF NOT EXISTS "telegram_tracked_messages_requestId_notificationType_cleanupStatus_idx"
  ON "telegram_tracked_messages" ("requestId", "notificationType", "cleanupStatus");
