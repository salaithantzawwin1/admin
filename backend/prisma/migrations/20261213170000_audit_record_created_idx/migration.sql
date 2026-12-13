-- Ferry refusal-history reads filter by recordId and order/limit by
-- createdAt (rejectedHistoryOf, the photo-by-id lookup, the janitor in-window
-- scan). Without this the planner bitmap-scans by action and sorts; with it
-- they index-scan newest-first under the take cap.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_logs_recordId_createdAt_idx"
  ON "audit_logs" ("recordId", "createdAt");
