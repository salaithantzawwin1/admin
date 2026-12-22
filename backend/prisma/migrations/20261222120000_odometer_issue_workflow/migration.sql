-- Odometer issue resolve/dismiss workflow: status, owner and latest reason
-- note per car request issue. Additive table; existing issues default to OPEN.
CREATE TABLE IF NOT EXISTS "odometer_issue_states" (
  "id" UUID NOT NULL,
  "issueType" TEXT NOT NULL,
  "issueKey" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "ownerId" UUID,
  "reason" TEXT,
  "updatedById" UUID,
  "updatedByUsername" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "odometer_issue_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "odometer_issue_states_issueType_issueKey_key"
  ON "odometer_issue_states"("issueType", "issueKey");
CREATE INDEX IF NOT EXISTS "odometer_issue_states_issueType_status_idx"
  ON "odometer_issue_states"("issueType", "status");
CREATE INDEX IF NOT EXISTS "odometer_issue_states_ownerId_idx"
  ON "odometer_issue_states"("ownerId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'odometer_issue_states_ownerId_fkey'
  ) THEN
    ALTER TABLE "odometer_issue_states"
      ADD CONSTRAINT "odometer_issue_states_ownerId_fkey"
      FOREIGN KEY ("ownerId") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
