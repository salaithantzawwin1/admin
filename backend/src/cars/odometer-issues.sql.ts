import { Prisma } from '@prisma/client';
import { KILO_NUDGE_AFTER_MS } from './odometer-files';

/**
 * Shared SQL for the Dashboard odometer issue counts, the Car Requests issue
 * filter and the issue workflow metadata. Keeping the WHERE rule in one place
 * stops the dashboard count and the list filter from drifting apart.
 */

export const CAR_ISSUE_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'DISMISSED'] as const;
export type CarIssueStatus = (typeof CAR_ISSUE_STATUSES)[number];
export const CAR_ISSUE_CLOSED_STATUSES = ['RESOLVED', 'DISMISSED'] as const;

export const CAR_ISSUE_REASON_LABELS: Record<string, string> = {
  CAR_COMPLETED_MISSING_READING: 'Completed trip is missing its departure or return odometer',
  CAR_PENDING_READY_MISSING_START: 'Pending Ready capture — departure odometer missing',
  CAR_PENDING_BACK_MISSING_END: 'Pending Back capture — return odometer missing',
  CAR_REJECTED_NOT_CORRECTED: 'Rejected odometer reading was not corrected',
  CAR_IN_PROGRESS_MISSING_DEPARTURE: 'Trip is in progress with no departure odometer',
  CAR_ODOMETER_ISSUE: 'Odometer reading needs checking',
};


/** Prefer the linked leg under the flag; fall back to the assignment projection. */
function legOr(useLeg: boolean, col: string): Prisma.Sql {
  const q = '"' + col + '"';
  return Prisma.sql`CASE WHEN ${useLeg} THEN lg.${Prisma.raw(q)} ELSE a.${Prisma.raw(q)} END`;
}

/** Missing departure/return reading check, leg-aware when the flag is on. */
function missingReadingSql(useLeg: boolean, col: 'startOdoKm' | 'endOdoKm'): Prisma.Sql {
  const legCol = col === 'startOdoKm' ? 'startOdoKm' : 'endOdoKm';
  const tripCol = col === 'startOdoKm' ? 'startMileage' : 'endMileage';
  return Prisma.sql`(
    (${useLeg} AND NOT EXISTS (
      SELECT 1 FROM car_trip_legs lgm WHERE lgm.id = a."activeLegId" AND lgm.${Prisma.raw('"' + legCol + '"')} IS NOT NULL
    ))
    OR (NOT ${useLeg} AND NOT EXISTS (
      SELECT 1 FROM car_trips tm WHERE tm."assignmentId" = a.id AND tm.${Prisma.raw('"' + tripCol + '"')} IS NOT NULL
    ))
  )`;
}

/** The unresolved car-trip odometer issue rule (aliases a / r / cr). */
export function carIssueBaseSql(useLeg = false): Prisma.Sql {
  return Prisma.sql`(
    (r.status = 'COMPLETED' AND (
      (${legOr(useLeg, 'startOdoKm')} IS NULL AND ${missingReadingSql(useLeg, 'startOdoKm')})
      OR (${legOr(useLeg, 'endOdoKm')} IS NULL AND ${missingReadingSql(useLeg, 'endOdoKm')})
    ))
    OR (${legOr(useLeg, 'pendingOdoStage')} = 'READY' AND ${legOr(useLeg, 'startOdoKm')} IS NULL)
    OR (${legOr(useLeg, 'pendingOdoStage')} = 'BACK' AND ${legOr(useLeg, 'endOdoKm')} IS NULL)
    OR (
      r.status = 'IN_PROGRESS'
      AND ${legOr(useLeg, 'releasedAt')} IS NULL
      AND ${legOr(useLeg, 'startOdoKm')} IS NULL
      AND ${legOr(useLeg, 'pendingOdoStage')} IS NULL
      AND cr."startDate" <= NOW() - (${KILO_NUDGE_AFTER_MS} * INTERVAL '1 millisecond')
      AND NOT EXISTS (
        SELECT 1 FROM car_trips t
        WHERE t."assignmentId" = a.id
          AND (t.status = 'STARTED' OR t."startMileage" IS NOT NULL)
      )
    )
    OR EXISTS (
      SELECT 1 FROM audit_logs l
      WHERE l.action = 'CAR_ODOMETER_REJECTED'
        AND l."recordId" = a."requestId"::text
        AND ((l."newValue"->>'stage' = 'READY' AND ${legOr(useLeg, 'startOdoKm')} IS NULL)
          OR (l."newValue"->>'stage' = 'BACK' AND ${legOr(useLeg, 'endOdoKm')} IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM audit_logs l2
          WHERE l2."recordId" = l."recordId"
            AND l2.action IN ('CAR_ODOMETER_RECORDED', 'CAR_ODOMETER_CORRECTED')
            AND (l2."newValue"->>'stage') = (l."newValue"->>'stage')
            AND l2."createdAt" > l."createdAt"
        )
    )
  )`;
}

/** Resolved or dismissed issues stay out of the Dashboard counts and open list. */
export function carIssueNotClosedSql(): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM odometer_issue_states s
    WHERE s."issueType" = 'CAR'
      AND s."issueKey" = a."requestId"
      AND s.status IN ('RESOLVED', 'DISMISSED')
  )`;
}

export function carIssueTripDateSql(useLeg = false): Prisma.Sql {
  return Prisma.sql`COALESCE(${legOr(useLeg, 'endOdoAt')}, ${legOr(useLeg, 'driverBackAtOfficeAt')}, cr."endDate", ${legOr(useLeg, 'assignedAt')}, r."createdAt")`;
}

/** Why this trip is flagged — one catalog code per issue row. */
export function carIssueReasonSql(useLeg = false): Prisma.Sql {
  return Prisma.sql`CASE
    WHEN ${legOr(useLeg, 'pendingOdoStage')} = 'READY' AND ${legOr(useLeg, 'startOdoKm')} IS NULL THEN 'CAR_PENDING_READY_MISSING_START'
    WHEN ${legOr(useLeg, 'pendingOdoStage')} = 'BACK' AND ${legOr(useLeg, 'endOdoKm')} IS NULL THEN 'CAR_PENDING_BACK_MISSING_END'
    WHEN EXISTS (
      SELECT 1 FROM audit_logs l
      WHERE l.action = 'CAR_ODOMETER_REJECTED'
        AND l."recordId" = a."requestId"::text
        AND ((l."newValue"->>'stage' = 'READY' AND ${legOr(useLeg, 'startOdoKm')} IS NULL)
          OR (l."newValue"->>'stage' = 'BACK' AND ${legOr(useLeg, 'endOdoKm')} IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM audit_logs l2
          WHERE l2."recordId" = l."recordId"
            AND l2.action IN ('CAR_ODOMETER_RECORDED', 'CAR_ODOMETER_CORRECTED')
            AND (l2."newValue"->>'stage') = (l."newValue"->>'stage')
            AND l2."createdAt" > l."createdAt"
        )
    ) THEN 'CAR_REJECTED_NOT_CORRECTED'
    WHEN r.status = 'COMPLETED' AND (
      (${legOr(useLeg, 'startOdoKm')} IS NULL AND ${missingReadingSql(useLeg, 'startOdoKm')})
      OR (${legOr(useLeg, 'endOdoKm')} IS NULL AND ${missingReadingSql(useLeg, 'endOdoKm')})
    ) THEN 'CAR_COMPLETED_MISSING_READING'
    WHEN r.status = 'IN_PROGRESS' AND ${legOr(useLeg, 'startOdoKm')} IS NULL AND ${legOr(useLeg, 'pendingOdoStage')} IS NULL THEN 'CAR_IN_PROGRESS_MISSING_DEPARTURE'
    ELSE 'CAR_ODOMETER_ISSUE'
  END`;
}
