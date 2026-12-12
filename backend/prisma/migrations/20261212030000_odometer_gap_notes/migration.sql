-- Fleet → Odometer gaps: the reason Administration gives for a distance that
-- no ferry trip or car assignment accounts for. A note only — the readings
-- themselves stay where they are (ferry_trips, car_assignments).
CREATE TABLE "odometer_gap_notes" (
    "id" UUID NOT NULL,
    "vehicleId" UUID NOT NULL,
    "fromAt" TIMESTAMP(3) NOT NULL,
    "fromKm" INTEGER NOT NULL,
    "fromSource" TEXT NOT NULL,
    "toAt" TIMESTAMP(3) NOT NULL,
    "toKm" INTEGER NOT NULL,
    "toSource" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "noteById" UUID,
    "noteByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "odometer_gap_notes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "odometer_gap_notes_vehicleId_fromAt_toAt_key"
    ON "odometer_gap_notes"("vehicleId", "fromAt", "toAt");

CREATE INDEX "odometer_gap_notes_vehicleId_idx" ON "odometer_gap_notes"("vehicleId");

ALTER TABLE "odometer_gap_notes"
    ADD CONSTRAINT "odometer_gap_notes_vehicleId_fkey"
    FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
