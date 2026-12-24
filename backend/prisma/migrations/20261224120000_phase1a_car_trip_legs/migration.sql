-- Plan §17.6 Phase 1A — additive schema for car_trip_legs / trip_change_logs.
-- Safe for old code: only new tables, nullable link columns, indexes.
-- Idempotent: IF NOT EXISTS + duplicate_object guards.

-- 1) Tables
CREATE TABLE IF NOT EXISTS "car_trip_legs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "requestId" UUID NOT NULL,
  "carRequestId" UUID,
  "assignmentId" UUID NOT NULL,
  "seq" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "vehicleId" UUID NOT NULL,
  "driverId" UUID,
  "assignedById" UUID NOT NULL,
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "tripInstruction" TEXT,
  "releasedAt" TIMESTAMP(3),
  "driverNotedAt" TIMESTAMP(3),
  "driverArrivedAt" TIMESTAMP(3),
  "driverBackAtOfficeAt" TIMESTAMP(3),
  "estimatedReturnAt" TIMESTAMP(3),
  "requesterDelayUntil" TIMESTAMP(3),
  "requesterDelayMinutes" INTEGER,
  "requesterDelayAskedAt" TIMESTAMP(3),
  "requesterArrivedAt" TIMESTAMP(3),
  "requesterReadyAt" TIMESTAMP(3),
  "requesterEtaCardSentAt" TIMESTAMP(3),
  "startOdoKm" INTEGER,
  "startOdoPhoto" TEXT,
  "startOdoAt" TIMESTAMP(3),
  "endOdoKm" INTEGER,
  "endOdoPhoto" TEXT,
  "endOdoAt" TIMESTAMP(3),
  "pendingOdoStage" TEXT,
  "pendingOdoPhoto" TEXT,
  "pendingOdoFileId" TEXT,
  "pendingOdoKm" INTEGER,
  "pendingOdoAt" TIMESTAMP(3),
  "odoReadKm" INTEGER,
  "odoReadAt" TIMESTAMP(3),
  "odoReadSource" TEXT,
  "odoReadConfidence" TEXT,
  "odoCheckedAt" TIMESTAMP(3),
  "telegramMessageId" TEXT,
  "replacedFromLegId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "car_trip_legs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "car_trip_legs_status_check" CHECK ("status" IN
    ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE','COMPLETED','RELEASED','CANCELLED')),
  CONSTRAINT "car_trip_legs_seq_check" CHECK ("seq" >= 1),
  CONSTRAINT "car_trip_legs_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "request_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_carRequestId_fkey" FOREIGN KEY ("carRequestId") REFERENCES "car_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "car_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON UPDATE CASCADE,
  CONSTRAINT "car_trip_legs_replacedFromLegId_fkey" FOREIGN KEY ("replacedFromLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "trip_change_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "requestId" UUID NOT NULL,
  "assignmentId" UUID,
  "legId" UUID,
  "oldLegId" UUID,
  "newLegId" UUID,
  "changeType" TEXT NOT NULL,
  "actorId" UUID,
  "actorName" TEXT,
  "reason" TEXT,
  "before" JSONB,
  "after" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "trip_change_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "trip_change_logs_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "request_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "trip_change_logs_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "car_assignments"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "trip_change_logs_legId_fkey" FOREIGN KEY ("legId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "trip_change_logs_oldLegId_fkey" FOREIGN KEY ("oldLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "trip_change_logs_newLegId_fkey" FOREIGN KEY ("newLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- 2) Nullable compatibility links (do not drop any unique constraint)
ALTER TABLE "car_assignments" ADD COLUMN IF NOT EXISTS "activeLegId" UUID;
ALTER TABLE "car_trips"       ADD COLUMN IF NOT EXISTS "legId" UUID;
ALTER TABLE "car_expenses"    ADD COLUMN IF NOT EXISTS "legId" UUID;

DO $$ BEGIN
  ALTER TABLE "car_assignments" ADD CONSTRAINT "car_assignments_activeLegId_fkey"
    FOREIGN KEY ("activeLegId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "car_trips" ADD CONSTRAINT "car_trips_legId_fkey"
    FOREIGN KEY ("legId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "car_expenses" ADD CONSTRAINT "car_expenses_legId_fkey"
    FOREIGN KEY ("legId") REFERENCES "car_trip_legs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3) Indexes + the one-ACTIVE-leg partial unique index (raw SQL; Prisma cannot express partial indexes)
CREATE UNIQUE INDEX IF NOT EXISTS "car_trip_legs_one_active_per_request"
  ON "car_trip_legs"("requestId")
  WHERE "status" IN ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE');
CREATE UNIQUE INDEX IF NOT EXISTS "car_trip_legs_assignmentId_seq_key" ON "car_trip_legs"("assignmentId", "seq");
CREATE INDEX IF NOT EXISTS "car_trip_legs_requestId_status_idx" ON "car_trip_legs"("requestId", "status");
CREATE INDEX IF NOT EXISTS "car_trip_legs_vehicleId_idx" ON "car_trip_legs"("vehicleId");
CREATE INDEX IF NOT EXISTS "car_trip_legs_driverId_idx" ON "car_trip_legs"("driverId");
CREATE INDEX IF NOT EXISTS "car_assignments_activeLegId_idx" ON "car_assignments"("activeLegId");
CREATE INDEX IF NOT EXISTS "car_trips_legId_idx" ON "car_trips"("legId");
CREATE INDEX IF NOT EXISTS "car_expenses_legId_idx" ON "car_expenses"("legId");
CREATE INDEX IF NOT EXISTS "trip_change_logs_requestId_createdAt_idx" ON "trip_change_logs"("requestId", "createdAt");
CREATE INDEX IF NOT EXISTS "trip_change_logs_legId_idx" ON "trip_change_logs"("legId");
CREATE INDEX IF NOT EXISTS "trip_change_logs_changeType_createdAt_idx" ON "trip_change_logs"("changeType", "createdAt");
