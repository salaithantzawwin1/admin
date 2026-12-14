-- P3-3 (Req 14, design D12): asset accounting follow-up fields. GRN
-- auto-registered assets carry the PO supplier; useful life and the
-- depreciation method are filled in later on the register and tracked on
-- the "needs details" list until then. All nullable — nothing is forced
-- at receiving, and existing rows keep their blanks.
ALTER TABLE "assets"
  ADD COLUMN "supplierId" UUID REFERENCES "suppliers"("id") ON DELETE SET NULL,
  ADD COLUMN "usefulLifeYears" INTEGER,
  ADD COLUMN "depreciationMethod" TEXT;

CREATE INDEX "assets_supplierId_idx" ON "assets"("supplierId");
