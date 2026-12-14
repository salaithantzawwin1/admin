-- P3-1 (Req 5 / ND-1, design D16): parallel IT technical review gate on
-- purchase_requests. itReviewRequired/itReviewStatus are recomputed from the
-- line categories on every DRAFT create/edit/correction; revisionNo counts
-- the RETURN -> edit cycles (D15 revision memory). Existing rows default to
-- NOT_REQUIRED — their lines' categories were typed before the gate existed,
-- so nothing retroactively pends.
ALTER TABLE "purchase_requests"
  ADD COLUMN "itReviewRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "itReviewStatus" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN "revisionNo" INTEGER NOT NULL DEFAULT 0;

-- The IT_HEAD role row (mirrors the seed; ApprovalAction.roleName is an enum,
-- so no role row is needed for the signature itself — this is the assignable
-- role Administration grants). Idempotent.
INSERT INTO "roles" (id, name, description)
VALUES (gen_random_uuid(), 'IT_HEAD', 'Reviews IT Category purchases (parallel IT technical review gate)')
ON CONFLICT (name) DO NOTHING;
