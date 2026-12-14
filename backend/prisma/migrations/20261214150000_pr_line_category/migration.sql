-- P2-4 (Req 4, D6): per-line Category, typed by the requester and
-- confirmed / corrected by Administration before approval.
ALTER TABLE "purchase_request_items"
  ADD COLUMN "category" TEXT;
