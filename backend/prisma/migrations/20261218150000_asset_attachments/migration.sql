-- Add asset ownership to attachments (invoice/bill papers per asset)
ALTER TABLE "attachments" ADD COLUMN "assetId" UUID;
CREATE INDEX "attachments_assetId_idx" ON "attachments"("assetId");
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_assetId_fkey"
  FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
