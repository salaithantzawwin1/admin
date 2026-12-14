-- Test 10 (D14): per-line category confirmation marker.
-- Nullable, additive: old lines stay unconfirmed (NULL) until
-- Administration confirms or sets the category through the existing
-- pricing / confirm-categories paths, which stamp these columns.
ALTER TABLE "purchase_request_items"
  ADD COLUMN "categoryConfirmedById" UUID,
  ADD COLUMN "categoryConfirmedAt" TIMESTAMP(3);
