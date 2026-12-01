-- P0 of docs/FERRY_TRIP_PLAN.md — ferry trips table, its status enum, the two
-- notification types the Administration cards store, and the partial unique
-- index that makes "one OPEN trip per driver" a database rule (review R13).

-- CreateEnum
CREATE TYPE "FerryTripStatus" AS ENUM ('OPEN', 'CLOSED', 'CANCELLED');

-- AlterEnum: the two D1 cards (§11.1 / §11.2)
ALTER TYPE "NotificationType" ADD VALUE 'FERRY_STARTED';
ALTER TYPE "NotificationType" ADD VALUE 'FERRY_START_STALLED';

-- CreateTable
CREATE TABLE "ferry_trips" (
    "id" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "vehicleId" UUID NOT NULL,
    "status" "FerryTripStatus" NOT NULL DEFAULT 'OPEN',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startOdoKm" INTEGER,
    "startOdoPhoto" TEXT,
    "endedAt" TIMESTAMP(3),
    "endOdoKm" INTEGER,
    "endOdoPhoto" TEXT,
    "adminStartAt" TIMESTAMP(3),
    "adminStallAt" TIMESTAMP(3),
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "driverNudgeAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "correctedById" UUID,
    "correctedAt" TIMESTAMP(3),
    "correctionNote" TEXT,
    "telegramMessageId" TEXT,
    "note" TEXT,

    CONSTRAINT "ferry_trips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ferry_trips_driverId_status_idx" ON "ferry_trips"("driverId", "status");

-- CreateIndex
CREATE INDEX "ferry_trips_vehicleId_startedAt_idx" ON "ferry_trips"("vehicleId", "startedAt");

-- CreateIndex (hand-written: Prisma cannot express a partial index, and the P2
-- guard is a check that two devices tapping at once can beat)
CREATE UNIQUE INDEX "ferry_one_open_per_driver" ON "ferry_trips"("driverId") WHERE "status" = 'OPEN';

-- AddForeignKey
ALTER TABLE "ferry_trips" ADD CONSTRAINT "ferry_trips_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ferry_trips" ADD CONSTRAINT "ferry_trips_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
