-- Asset register extra fields (2026-12-18): owning department, ownership type,
-- disposal date, disposal method and disposal proceeds.
ALTER TABLE "assets"
  ADD COLUMN "departmentId" UUID,
  ADD COLUMN "ownershipType" TEXT,
  ADD COLUMN "disposalDate" TIMESTAMP(3),
  ADD COLUMN "disposalMethod" TEXT,
  ADD COLUMN "disposalProceeds" DECIMAL(12,2);

CREATE INDEX "assets_departmentId_idx" ON "assets"("departmentId");

ALTER TABLE "assets" ADD CONSTRAINT "assets_departmentId_fkey"
  FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
