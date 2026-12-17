-- IT asset accessories: a monitor / keyboard / mouse attached to a desktop
-- system box (kept separate from asset_installations, the consumable part link:
-- attaching a peripheral moves no cost and changes no status).
CREATE TABLE "asset_accessories" (
    "id" UUID NOT NULL,
    "parentAssetId" UUID NOT NULL,
    "accessoryAssetId" UUID NOT NULL,
    "attachedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "detachedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "asset_accessories_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "asset_accessories_parentAssetId_idx" ON "asset_accessories"("parentAssetId");
CREATE INDEX "asset_accessories_accessoryAssetId_idx" ON "asset_accessories"("accessoryAssetId");

ALTER TABLE "asset_accessories" ADD CONSTRAINT "asset_accessories_parentAssetId_fkey"
  FOREIGN KEY ("parentAssetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "asset_accessories" ADD CONSTRAINT "asset_accessories_accessoryAssetId_fkey"
  FOREIGN KEY ("accessoryAssetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "asset_accessories" ADD CONSTRAINT "asset_accessories_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON UPDATE CASCADE;

-- Warranty expiry date on assets (IT equipment).
ALTER TABLE "assets" ADD COLUMN "warrantyUntil" TIMESTAMP(3);
