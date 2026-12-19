-- =============================================================
-- User Manual Tiptap migration Phase A: add bodyJson + lockVersion
-- Additive only. Idempotent: safe to re-apply.
-- =============================================================

ALTER TABLE "manual_sections" ADD COLUMN IF NOT EXISTS "bodyJson" JSONB;
ALTER TABLE "manual_sections" ADD COLUMN IF NOT EXISTS "lockVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "manual_versions" ADD COLUMN IF NOT EXISTS "bodyJson" JSONB;