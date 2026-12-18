-- Manual 1-12: version history + last-reviewed stamp
ALTER TABLE manual_sections ADD COLUMN IF NOT EXISTS "lastCheckedAt" TIMESTAMPTZ(6);
CREATE TABLE IF NOT EXISTS manual_versions (
  id UUID PRIMARY KEY,
  "sectionId" UUID NOT NULL REFERENCES manual_sections(id) ON DELETE CASCADE,
  "titleEn" TEXT NOT NULL,
  "titleMm" TEXT,
  "bodyHtml" TEXT NOT NULL,
  status TEXT NOT NULL,
  "savedById" UUID,
  "savedByName" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "manual_versions_sectionId_createdAt_idx" ON manual_versions("sectionId", "createdAt");
