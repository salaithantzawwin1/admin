-- =============================================================
-- User Manual screenshots: attachments can belong to a manual page.
-- The page body then embeds /api/attachments/<id>/download.
-- Idempotent: safe to re-apply after a rolled-back attempt.
-- =============================================================

ALTER TABLE "attachments" ADD COLUMN IF NOT EXISTS "manualSectionId" UUID;

CREATE INDEX IF NOT EXISTS "attachments_manualSectionId_idx" ON "attachments"("manualSectionId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'attachments_manualSectionId_fkey'
  ) THEN
    ALTER TABLE "attachments"
      ADD CONSTRAINT "attachments_manualSectionId_fkey"
      FOREIGN KEY ("manualSectionId") REFERENCES "manual_sections"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
