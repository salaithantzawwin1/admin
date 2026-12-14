-- P3-8 (D17): comment visibility on approval actions. Nullable, additive:
-- old rows stay NULL and render as today (public); new rows default PUBLIC
-- in the service layer. INTERNAL hides the row from the requester.
ALTER TABLE "approval_actions"
  ADD COLUMN "commentVisibility" VARCHAR(16);
