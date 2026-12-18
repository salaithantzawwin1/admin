-- Asset register extra fields (2026-12-18): condition, invoice/PO ref, custodian
-- account link, residual (salvage) value and disposal approver.
ALTER TABLE "assets"
  ADD COLUMN "condition" TEXT,
  ADD COLUMN "invoiceRef" TEXT,
  ADD COLUMN "custodianUserId" UUID,
  ADD COLUMN "residualValue" DECIMAL(12,2),
  ADD COLUMN "disposalApprovedBy" TEXT;

CREATE INDEX "assets_custodianUserId_idx" ON "assets"("custodianUserId");

ALTER TABLE "assets" ADD CONSTRAINT "assets_custodianUserId_fkey"
  FOREIGN KEY ("custodianUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
