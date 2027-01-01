-- Record who marked a manual page as reviewed (last reviewer shown in Manage).
ALTER TABLE "manual_sections"
  ADD COLUMN IF NOT EXISTS "lastCheckedByName" TEXT;
