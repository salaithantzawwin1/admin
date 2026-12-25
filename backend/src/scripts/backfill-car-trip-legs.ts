/**
 * Plan §17.6 Phase 1B — idempotent backfill of Leg 1 for existing car assignments.
 *
 * Default mode is a read-only dry run. `--apply` fills car_trip_legs (seq=1),
 * the nullable pointers (car_assignments.activeLegId, car_trips.legId,
 * car_expenses.legId) and reconciles the Q14 odometer mismatch in one
 * transaction. `--verify` runs the Step 3 verification queries.
 *
 * Usage (inside the backend container):
 *   node dist/scripts/backfill-car-trip-legs.js            # dry-run
 *   node dist/scripts/backfill-car-trip-legs.js --apply
 *   node dist/scripts/backfill-car-trip-legs.js --verify
 *
 * The script refuses to apply when preflight finds errors (duplicate
 * assignment per request, partial backfill state, multiple active legs
 * preview, unexpected existing legs).
 */
import { PrismaClient } from '@prisma/client';

export const LEG_STATUSES = [
  'ASSIGNED', 'NOTED', 'READY', 'DEPARTED', 'BACK_AT_OFFICE',
  'COMPLETED', 'RELEASED', 'CANCELLED',
];

const ZERO_APPLIED = {
  legsInserted: 0, pointersSet: 0, tripsLinked: 0,
  expensesLinked: 0, reconcileLogs: 0, odoMirrored: 0,
};

function statusCase(): string {
  return `CASE
    WHEN t.status = 'COMPLETED' THEN 'COMPLETED'
    WHEN t.status = 'CANCELLED' THEN 'CANCELLED'
    WHEN a."releasedAt" IS NOT NULL THEN 'RELEASED'
    WHEN a."driverBackAtOfficeAt" IS NOT NULL THEN 'BACK_AT_OFFICE'
    WHEN t.status = 'STARTED' OR a."startOdoAt" IS NOT NULL OR a."startOdoKm" IS NOT NULL THEN 'DEPARTED'
    WHEN a."pendingOdoStage" = 'READY' OR a."driverArrivedAt" IS NOT NULL THEN 'READY'
    WHEN a."driverNotedAt" IS NOT NULL THEN 'NOTED'
    ELSE 'ASSIGNED'
  END`;
}

export async function runPreflight(c: any): Promise<any> {
  const baseline = (await c.$queryRawUnsafe(`SELECT
    (SELECT count(*)::int FROM "car_assignments") AS assignments,
    (SELECT count(*)::int FROM "car_trips") AS trips,
    (SELECT count(*)::int FROM "car_requests") AS car_requests,
    (SELECT count(*)::int FROM "car_expenses" WHERE "tripId" IS NOT NULL) AS trip_expenses,
    (SELECT count(*)::int FROM "car_expenses" WHERE "tripId" IS NULL) AS standalone_fuel,
    (SELECT count(*)::int FROM "car_trip_legs") AS existing_legs
  `))[0];
  const duplicates = await c.$queryRawUnsafe(
    `SELECT "requestId", count(*)::int AS n FROM "car_assignments" GROUP BY 1 HAVING count(*) > 1`);
  const unexpectedSeq = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE seq <> 1`))[0].n;
  const missingLeg = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_assignments" a
      WHERE NOT EXISTS (SELECT 1 FROM "car_trip_legs" l
                        WHERE l."assignmentId" = a.id AND l.seq = 1)`))[0].n;
  const activePreview = await c.$queryRawUnsafe(
    `WITH mapped AS (
       SELECT a."requestId",
         CASE WHEN t.status IN ('COMPLETED','CANCELLED') OR a."releasedAt" IS NOT NULL
              THEN 'TERMINAL' ELSE 'ACTIVE' END AS cls
       FROM "car_assignments" a
       LEFT JOIN "car_trips" t ON t."assignmentId" = a.id
     )
     SELECT "requestId", count(*)::int AS n FROM mapped
     WHERE cls = 'ACTIVE' GROUP BY 1 HAVING count(*) > 1`);

  const errors: string[] = [];
  if (duplicates.length > 0) errors.push('duplicate_assignment_per_request');
  if (unexpectedSeq > 0) errors.push('unexpected_existing_legs_seq_gt1');
  if (baseline.existing_legs > 0 && missingLeg > 0) errors.push('partial_backfill_state');
  if (activePreview.length > 0) errors.push('multiple_active_per_request_preview');

  return {
    baseline: {
      assignments: baseline.assignments,
      trips: baseline.trips,
      car_requests: baseline.car_requests,
      trip_expenses: baseline.trip_expenses,
      standalone_fuel: baseline.standalone_fuel,
      existing_legs: baseline.existing_legs,
      assignmentsWithoutSeq1Leg: missingLeg,
    },
    errors,
  };
}

async function legacyParity(c: any): Promise<any> {
  const r = (await c.$queryRawUnsafe(`SELECT
    count(*) FILTER (WHERE a."pendingOdoStage" = 'READY' AND a."startOdoKm" IS NOT NULL)::int AS ready_with_start_km,
    count(*) FILTER (WHERE a."pendingOdoStage" = 'READY' AND a."startOdoKm" IS NULL)::int AS ready_without_start_km,
    count(*) FILTER (WHERE a."pendingOdoStage" = 'READY' AND a."startOdoAt" IS NOT NULL)::int AS ready_with_start_at,
    count(*) FILTER (WHERE a."driverArrivedAt" IS NOT NULL AND a."startOdoKm" IS NULL)::int AS arrived_without_start_km
    FROM "car_assignments" a`))[0];
  return {
    ready_with_start_km: r.ready_with_start_km,
    ready_without_start_km: r.ready_without_start_km,
    ready_with_start_at: r.ready_with_start_at,
    arrived_without_start_km: r.arrived_without_start_km,
  };
}

async function mismatchPreview(c: any): Promise<any[]> {
  return c.$queryRawUnsafe(
    `SELECT a.id AS "assignmentId", a."requestId", t.id AS "tripId",
       t."startMileage", a."startOdoKm", t."endMileage", a."endOdoKm"
     FROM "car_trips" t JOIN "car_assignments" a ON a.id = t."assignmentId"
     WHERE (a."startOdoKm" IS NOT NULL AND t."startMileage" IS DISTINCT FROM a."startOdoKm")
        OR (a."endOdoKm" IS NOT NULL AND t."endMileage" IS DISTINCT FROM a."endOdoKm")
     ORDER BY a.id`);
}

export async function runDryRun(c: any): Promise<any> {
  const preflight = await runPreflight(c);
  const statusRows = await c.$queryRawUnsafe(
    `WITH mapped AS (
       SELECT a.id, ${statusCase()} AS leg_status
       FROM "car_assignments" a
       LEFT JOIN "car_trips" t ON t."assignmentId" = a.id
     )
     SELECT leg_status, count(*)::int AS n FROM mapped GROUP BY 1 ORDER BY 1`);
  const statusMapping: Record<string, number> = {};
  for (const s of LEG_STATUSES) statusMapping[s] = 0;
  for (const r of statusRows) statusMapping[r.leg_status] = Number(r.n);

  const parity = await legacyParity(c);
  const preview = await mismatchPreview(c);

  const planned = {
    legsToInsert: preflight.baseline.assignmentsWithoutSeq1Leg,
    pointersToSet: (await c.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "car_assignments" WHERE "activeLegId" IS NULL`))[0].n,
    tripsToLink: (await c.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "car_trips" WHERE "legId" IS NULL`))[0].n,
    expensesToLink: (await c.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "car_expenses" e
         JOIN "car_trips" t ON t.id = e."tripId" WHERE e."legId" IS NULL`))[0].n,
    odoReconcileRows: preview.length,
  };

  return {
    mode: 'dry-run',
    ok: preflight.errors.length === 0,
    preflight,
    statusMapping,
    parity,
    odometerMismatchPreview: preview,
    planned,
  };
}

const INSERT_LEGS_SQL = `
INSERT INTO "car_trip_legs" (
  "id", "requestId", "carRequestId", "assignmentId", "seq", "status",
  "vehicleId", "driverId", "assignedById", "assignedAt", "tripInstruction",
  "releasedAt", "driverNotedAt", "driverArrivedAt", "driverBackAtOfficeAt",
  "estimatedReturnAt", "requesterDelayUntil", "requesterDelayMinutes", "requesterDelayAskedAt",
  "requesterArrivedAt", "requesterReadyAt", "requesterEtaCardSentAt",
  "startOdoKm", "startOdoPhoto", "startOdoAt", "endOdoKm", "endOdoPhoto", "endOdoAt",
  "pendingOdoStage", "pendingOdoPhoto", "pendingOdoFileId", "pendingOdoKm", "pendingOdoAt",
  "odoReadKm", "odoReadAt", "odoReadSource", "odoReadConfidence", "odoCheckedAt",
  "telegramMessageId", "createdAt", "updatedAt"
)
SELECT gen_random_uuid(), a."requestId", a."carRequestId", a.id, 1,
  ${statusCase()},
  a."vehicleId", a."driverId", a."assignedById", a."assignedAt", a."tripInstruction",
  a."releasedAt", a."driverNotedAt", a."driverArrivedAt", a."driverBackAtOfficeAt",
  a."estimatedReturnAt", a."requesterDelayUntil", a."requesterDelayMinutes", a."requesterDelayAskedAt",
  a."requesterArrivedAt", a."requesterReadyAt", a."requesterEtaCardSentAt",
  a."startOdoKm", a."startOdoPhoto", a."startOdoAt", a."endOdoKm", a."endOdoPhoto", a."endOdoAt",
  a."pendingOdoStage", a."pendingOdoPhoto", a."pendingOdoFileId", a."pendingOdoKm", a."pendingOdoAt",
  a."odoReadKm", a."odoReadAt", a."odoReadSource", a."odoReadConfidence", a."odoCheckedAt",
  a."telegramMessageId",
  COALESCE(a."assignedAt", CURRENT_TIMESTAMP), COALESCE(a."assignedAt", CURRENT_TIMESTAMP)
FROM "car_assignments" a
LEFT JOIN "car_trips" t ON t."assignmentId" = a.id
ON CONFLICT ("assignmentId", "seq") DO NOTHING`;

const RECONCILE_LOG_SQL = `
WITH diff AS (
  SELECT t.id, t."startMileage", t."endMileage", l."startOdoKm" AS leg_start, l."endOdoKm" AS leg_end
  FROM "car_trips" t JOIN "car_trip_legs" l ON l.id = t."legId"
  WHERE (l."startOdoKm" IS NOT NULL AND t."startMileage" IS DISTINCT FROM l."startOdoKm")
     OR (l."endOdoKm" IS NOT NULL AND t."endMileage" IS DISTINCT FROM l."endOdoKm")
)
INSERT INTO "trip_change_logs" ("id","requestId","assignmentId","legId","changeType","actorName","reason","before","after")
SELECT gen_random_uuid(), a."requestId", a.id, a."activeLegId", 'BACKFILL_RECONCILE_ODO', 'BACKFILL',
  'Q14: leg odometer wins over trip mirror',
  jsonb_build_object('tripId', d.id, 'startMileage', d."startMileage", 'endMileage', d."endMileage"),
  jsonb_build_object('startMileage', d.leg_start, 'endMileage', d.leg_end)
FROM diff d JOIN "car_trips" t ON t.id = d.id JOIN "car_assignments" a ON a.id = t."assignmentId"`;

const MIRROR_SQL = `
UPDATE "car_trips" t
SET "startMileage" = COALESCE(l."startOdoKm", t."startMileage"),
    "endMileage"   = COALESCE(l."endOdoKm",   t."endMileage")
FROM "car_trip_legs" l
WHERE t."legId" = l.id
  AND ((l."startOdoKm" IS NOT NULL AND t."startMileage" IS DISTINCT FROM l."startOdoKm")
    OR (l."endOdoKm" IS NOT NULL AND t."endMileage" IS DISTINCT FROM l."endOdoKm"))`;

export async function runApply(prisma: any): Promise<any> {
  return prisma.$transaction(async (tx: any) => {
    const preflight = await runPreflight(tx);
    if (preflight.errors.length > 0) {
      return { mode: 'apply', ok: false, refused: true, preflight, applied: { ...ZERO_APPLIED } };
    }
    const legsInserted = Number(await tx.$executeRawUnsafe(INSERT_LEGS_SQL));
    const pointersSet = Number(await tx.$executeRawUnsafe(
      `UPDATE "car_assignments" a
       SET "activeLegId" = l.id
       FROM "car_trip_legs" l
       WHERE l."assignmentId" = a.id AND l.seq = 1 AND a."activeLegId" IS NULL`));
    const tripsLinked = Number(await tx.$executeRawUnsafe(
      `UPDATE "car_trips" t
       SET "legId" = a."activeLegId"
       FROM "car_assignments" a
       WHERE a.id = t."assignmentId" AND t."legId" IS NULL AND a."activeLegId" IS NOT NULL`));
    const expensesLinked = Number(await tx.$executeRawUnsafe(
      `UPDATE "car_expenses" e
       SET "legId" = t."legId"
       FROM "car_trips" t
       WHERE e."tripId" = t.id AND e."legId" IS NULL AND t."legId" IS NOT NULL`));
    const reconcileLogs = Number(await tx.$executeRawUnsafe(RECONCILE_LOG_SQL));
    const odoMirrored = Number(await tx.$executeRawUnsafe(MIRROR_SQL));
    return {
      mode: 'apply',
      ok: true,
      refused: false,
      preflight,
      applied: { legsInserted, pointersSet, tripsLinked, expensesLinked, reconcileLogs, odoMirrored },
    };
  }, { timeout: 60000 });
}

export async function runVerification(c: any): Promise<any> {
  const counts = (await c.$queryRawUnsafe(
    `SELECT (SELECT count(*)::int FROM "car_trip_legs") AS legs,
            (SELECT count(*)::int FROM "car_assignments") AS assignments`))[0];
  const seqAnomalies = await c.$queryRawUnsafe(
    `SELECT "assignmentId", count(*)::int AS n, min(seq)::int AS min_seq, max(seq)::int AS max_seq
     FROM "car_trip_legs" GROUP BY 1 HAVING count(*) <> max(seq) OR min(seq) <> 1`);
  const missingPointer = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_assignments" WHERE "activeLegId" IS NULL`))[0].n;
  const badPointer = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_assignments" a
       JOIN "car_trip_legs" l ON l.id = a."activeLegId"
     WHERE l."assignmentId" <> a.id OR l."requestId" <> a."requestId"`))[0].n;
  const activeContractViolations = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_assignments" a
     LEFT JOIN "car_trips" t ON t."assignmentId" = a.id
     WHERE NOT (t.status IN ('COMPLETED','CANCELLED') OR a."releasedAt" IS NOT NULL)
       AND (SELECT count(*) FROM "car_trip_legs" x
            WHERE x."assignmentId" = a.id
              AND x."status" IN ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE')) <> 1`))[0].n;
  const tripsMissingLeg = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_trips" t
       JOIN "car_assignments" a ON a.id = t."assignmentId"
     WHERE t."legId" IS DISTINCT FROM a."activeLegId"`))[0].n;
  const tripExpenseMissingLeg = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_expenses" e
       JOIN "car_trips" t ON t.id = e."tripId"
     WHERE e."legId" IS DISTINCT FROM t."legId"`))[0].n;
  const standaloneWithLeg = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_expenses" WHERE "tripId" IS NULL AND "legId" IS NOT NULL`))[0].n;
  const odoMismatch = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "car_trips" t JOIN "car_trip_legs" l ON l.id = t."legId"
     WHERE (l."startOdoKm" IS NOT NULL AND t."startMileage" IS DISTINCT FROM l."startOdoKm")
        OR (l."endOdoKm" IS NOT NULL AND t."endMileage" IS DISTINCT FROM l."endOdoKm")`))[0].n;
  const missingOdo = (await c.$queryRawUnsafe(
    `SELECT count(*) FILTER (WHERE "startOdoKm" IS NULL)::int AS legs_missing_start,
            count(*) FILTER (WHERE "endOdoKm" IS NULL)::int AS legs_missing_end
     FROM "car_trip_legs"`))[0];
  const backfillLogs = (await c.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "changeType" = 'BACKFILL_RECONCILE_ODO'`))[0].n;

  const violations = {
    legCountMismatch: counts.legs === counts.assignments ? 0 : 1,
    seqAnomalies: seqAnomalies.length,
    missingPointer,
    badPointer,
    activeContractViolations,
    tripsMissingLeg,
    tripExpenseMissingLeg,
    standaloneWithLeg,
    odoMismatch,
  };
  const violationTotal = Object.values(violations).reduce((a, b) => a + b, 0);
  return {
    mode: 'verify',
    ok: violationTotal === 0,
    counts: { legs: counts.legs, assignments: counts.assignments },
    seqAnomalies,
    missingPointer,
    badPointer,
    activeContractViolations,
    tripsMissingLeg,
    tripExpenseMissingLeg,
    standaloneWithLeg,
    odoMismatch,
    legsMissingStart: missingOdo.legs_missing_start,
    legsMissingEnd: missingOdo.legs_missing_end,
    backfillLogs,
    violations,
    violationTotal,
  };
}

async function cli(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const apply = process.argv.includes('--apply');
    const verify = process.argv.includes('--verify');
    const report = apply
      ? await runApply(prisma)
      : verify
        ? await runVerification(prisma)
        : await runDryRun(prisma);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  cli().catch((e: any) => {
    console.error('backfill failed:', e && e.stack ? e.stack : e);
    process.exit(1);
  });
}
