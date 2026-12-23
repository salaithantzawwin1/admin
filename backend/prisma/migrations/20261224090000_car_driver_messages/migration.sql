-- Plan §16 driver-chat cleanup tracker. Additive table; no existing data changes.
CREATE TABLE IF NOT EXISTS "car_driver_messages" (
  "id" UUID NOT NULL,
  "assignmentId" UUID,
  "legStage" TEXT,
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
  CONSTRAINT "car_driver_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "car_driver_messages_chatId_messageId_role_key"
  ON "car_driver_messages"("chatId", "messageId", "role");
CREATE INDEX IF NOT EXISTS "car_driver_messages_assignmentId_legStage_role_idx"
  ON "car_driver_messages"("assignmentId", "legStage", "role");
CREATE INDEX IF NOT EXISTS "car_driver_messages_cleanupStatus_cleanupAttemptedAt_idx"
  ON "car_driver_messages"("cleanupStatus", "cleanupAttemptedAt");
