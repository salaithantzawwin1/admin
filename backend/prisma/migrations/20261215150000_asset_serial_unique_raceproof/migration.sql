-- Test 21 (acceptance): make the asset serial-number rule safe under
-- concurrent creates. assertSerialFree is check-then-insert: two requests
-- can both pass the check and both save the same serial. This migration
-- adds a normalized key column and a partial unique index on it; the
-- service writes the key on every serial write and translates the index
-- rejection (P2002) into the same 409 the up-front check throws.
ALTER TABLE "assets" ADD COLUMN "serialNumberNormalized" TEXT;

UPDATE "assets"
SET "serialNumberNormalized" = UPPER(TRIM("serialNumber"))
WHERE "serialNumber" IS NOT NULL AND TRIM("serialNumber") <> '';

-- Legacy duplicates (same serial, different case/whitespace) would block
-- index creation. Keep the EARLIEST row per key and blank the rest — the
-- kept row is the one other audits/notices already point at.
UPDATE "assets" a
SET "serialNumber" = NULL, "serialNumberNormalized" = NULL
WHERE a."serialNumberNormalized" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "assets" b
    WHERE b."serialNumberNormalized" = a."serialNumberNormalized"
      AND (b."createdAt", b."id") < (a."createdAt", a."id")
  );

CREATE UNIQUE INDEX "assets_serial_key_idx"
  ON "assets" ("serialNumberNormalized")
  WHERE "serialNumberNormalized" IS NOT NULL;
