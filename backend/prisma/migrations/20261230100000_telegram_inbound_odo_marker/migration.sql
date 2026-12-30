-- P4 per-message inbound exclusion marker: link an inbound Telegram photo/number
-- to the odometer attempt that claimed it, so consumed/rejected/ferry rows are
-- never offered again to another capture. Additive forward-only columns.
ALTER TABLE "telegram_inbound_messages"
  ADD COLUMN IF NOT EXISTS "odoUse" TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS "odoOwnerType" TEXT,
  ADD COLUMN IF NOT EXISTS "odoOwnerId" TEXT,
  ADD COLUMN IF NOT EXISTS "odoStage" TEXT,
  ADD COLUMN IF NOT EXISTS "odoAttemptAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "odoUsedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "tg_inbound_odo_use_idx"
  ON "telegram_inbound_messages" ("chatId", "odoUse", "receivedAt");

CREATE INDEX IF NOT EXISTS "tg_inbound_odo_owner_idx"
  ON "telegram_inbound_messages" ("odoOwnerType", "odoOwnerId", "odoStage", "odoAttemptAt");
