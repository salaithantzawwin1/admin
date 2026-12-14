-- P2-5 (Req 7 / ND-2): the > MMK 10,000,000 band becomes
-- Department Head -> BRANCH_HEAD -> Administration -> Finance -> Management.
--
-- In-flight documents keep their frozen workflow (P2-1), but a document already
-- running on this chain would see shifted levels, so the chain is left alone
-- while any document is still pending on it; the next deployment re-runs this
-- block (idempotent) after those finish.
DO $$
DECLARE
  wf RECORD;
BEGIN
  FOR wf IN
    SELECT id FROM "approval_workflows"
    WHERE module = 'PURCHASE_REQUEST' AND active AND "minAmount" = 10000001
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM "approval_steps" WHERE "workflowId" = wf.id AND "roleName" = 'BRANCH_HEAD'
    ) AND NOT EXISTS (
      SELECT 1 FROM "request_documents" WHERE "workflowId" = wf.id AND status = 'PENDING_APPROVAL'
    ) THEN
      -- move 4 -> 5, 3 -> 4, 2 -> 3 (descending avoids the unique level clash)
      UPDATE "approval_steps" SET level = level + 1 WHERE "workflowId" = wf.id AND level = 4;
      UPDATE "approval_steps" SET level = level + 1 WHERE "workflowId" = wf.id AND level = 3;
      UPDATE "approval_steps" SET level = level + 1 WHERE "workflowId" = wf.id AND level = 2;
      INSERT INTO "approval_steps" (id, "workflowId", level, "roleName", "minApprovals", "createdAt")
      VALUES (gen_random_uuid(), wf.id, 2, 'BRANCH_HEAD', 1, now());
    END IF;
  END LOOP;
END $$;
