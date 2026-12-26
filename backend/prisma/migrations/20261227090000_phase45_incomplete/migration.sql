-- Plan §15 Phase 4–5 (Q7): additive request status for closing a request INCOMPLETE
-- when no replacement car is available. Admin-only close via API; old statuses unchanged.
ALTER TYPE "WorkflowStatus" ADD VALUE IF NOT EXISTS 'INCOMPLETE';
