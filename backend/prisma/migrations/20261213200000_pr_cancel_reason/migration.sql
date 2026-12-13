-- P1-6 (spec S8): a cancel always needs a written reason. Nullable so rows cancelled before this rule keep their history; new cancels are enforced in WorkflowService.cancel / cancelApproved.
ALTER TABLE "request_documents" ADD COLUMN "cancelReason" TEXT;
