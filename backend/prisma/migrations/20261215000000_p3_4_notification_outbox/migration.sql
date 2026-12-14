-- P3-4 (Req 17 / ND-5): notification outbox + queue.
-- In-app notifications stay the system of record. This table queues the
-- secondary email channel: one row per recipient email, drained by a cron
-- worker with retry/backoff. Additive only — new enum values, one new
-- table, two FK indexes. Nothing is backfilled or rewritten.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PO_CREATED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PO_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'APPROVED_INTERMEDIATE';

CREATE TYPE "NotificationDeliveryChannel" AS ENUM ('EMAIL');
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

CREATE TABLE "notification_deliveries" (
    "id" UUID NOT NULL,
    "notificationId" UUID,
    "userId" UUID NOT NULL,
    "channel" "NotificationDeliveryChannel" NOT NULL DEFAULT 'EMAIL',
    "recipient" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT,
    "link" TEXT,
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "notification_deliveries_status_nextAttemptAt_idx" ON "notification_deliveries"("status", "nextAttemptAt");
CREATE INDEX "notification_deliveries_userId_idx" ON "notification_deliveries"("userId");
CREATE INDEX "notification_deliveries_notificationId_idx" ON "notification_deliveries"("notificationId");

ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "notifications"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
