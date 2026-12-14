-- Multi-unit asset completion: provenance link from an asset to its PO line.
-- Each unit registered by a GRN now stamps purchaseOrderItemId, so PR completion
-- checks accounting fields on every unit (the PO line assetId holds only the first).
ALTER TABLE "assets"
  ADD COLUMN "purchaseOrderItemId" UUID;

CREATE INDEX "assets_purchaseOrderItemId_idx" ON "assets"("purchaseOrderItemId");

ALTER TABLE "assets"
  ADD CONSTRAINT "assets_purchaseOrderItemId_fkey" FOREIGN KEY ("purchaseOrderItemId")
  REFERENCES "purchase_order_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
