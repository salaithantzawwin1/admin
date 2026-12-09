-- Sequential head routing: one Department Head step, one head on turn.
--
-- headTurnUserId is the head who holds the step now (the first head with an
-- active account). headTurnAt is when that head received it; after
-- HEAD_HANDOFF_AFTER_HOURS with no decision the step passes to the next head.
-- Both columns are nullable, so in-flight and single-head data keep working.

ALTER TABLE "request_documents" ADD COLUMN "headTurnUserId" UUID;
ALTER TABLE "request_documents" ADD COLUMN "headTurnAt" TIMESTAMP(3);

CREATE INDEX "request_documents_headTurnUserId_idx" ON "request_documents"("headTurnUserId");
