-- Phase 4-5: link a maintenance asset to the fleet vehicle it belongs to.
-- Nullable + unique on assets; existing VEH-<vehicleNo> assets are backfilled.
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "vehicleId" UUID;

UPDATE "assets" a
SET "vehicleId" = v."id"
FROM "vehicles" v
WHERE a."vehicleId" IS NULL
  AND a."assetCode" = 'VEH-' || v."vehicleNo";

CREATE UNIQUE INDEX IF NOT EXISTS "assets_vehicleId_key" ON "assets"("vehicleId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assets_vehicleId_fkey') THEN
    ALTER TABLE "assets"
      ADD CONSTRAINT "assets_vehicleId_fkey"
      FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
