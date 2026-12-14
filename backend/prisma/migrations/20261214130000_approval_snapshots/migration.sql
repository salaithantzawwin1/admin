-- P2-1: approval role snapshots + frozen workflow on the document.
-- D3: each action records the step role, the workflow and who it acts for.
-- D4: the document freezes its workflow at submit and stamps the level clock.
-- D5: approval workflows can name a department (seam; NULL = global).
ALTER TABLE "approval_actions"
  ADD COLUMN "roleName" "RoleName",
  ADD COLUMN "workflowId" UUID,
  ADD COLUMN "actingForId" UUID;

ALTER TABLE "request_documents"
  ADD COLUMN "workflowId" UUID,
  ADD COLUMN "levelEnteredAt" TIMESTAMP(3);

ALTER TABLE "approval_workflows"
  ADD COLUMN "departmentId" UUID;

-- in-flight rows: the level clock started when they were submitted
UPDATE "request_documents"
SET "levelEnteredAt" = "submittedAt"
WHERE "status" = 'PENDING_APPROVAL' AND "submittedAt" IS NOT NULL;
