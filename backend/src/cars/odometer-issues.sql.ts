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

/** The unresolved car-trip odometer issue rule (aliases a / r / cr). */
export function carIssueBaseSql(): Prisma.Sql {
  return Prisma.sql`(
    (r.status = 'COMPLETED' AND (
      (a."startOdoKm" IS NULL AND NOT EXISTS (
        SELECT 1 FROM car_trips ts WHERE ts."assignmentId" = a.id AND ts."startMileage" IS NOT NULL
      ))
      OR (a."endOdoKm" IS NULL AND NOT EXISTS (
        SELECT 1 FROM car_trips te WHERE te."assignmentId" = a.id AND te."endMileage" IS NOT NULL
      ))
    ))
    OR (a."pendingOdoStage" = 'READY' AND a."startOdoKm" IS NULL)
    OR (a."pendingOdoStage" = 'BACK' AND a."endOdoKm" IS NULL)
    OR (
      r.status = 'IN_PROGRESS'
      AND a."releasedAt" IS NULL
      AND a."startOdoKm" IS NULL
      AND a."pendingOdoStage" IS NULL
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
        AND ((l."newValue"->>'stage' = 'READY' AND a."startOdoKm" IS NULL)
          OR (l."newValue"->>'stage' = 'BACK' AND a."endOdoKm" IS NULL))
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

export const carIssueTripDateSql = Prisma.sql`COALESCE(a."endOdoAt", a."driverBackAtOfficeAt", cr."endDate", a."assignedAt", r."createdAt")`;

/** Why this trip is flagged — one catalog code per issue row. */
export function carIssueReasonSql(): Prisma.Sql {
  return Prisma.sql`CASE
    WHEN a."pendingOdoStage" = 'READY' AND a."startOdoKm" IS NULL THEN 'CAR_PENDING_READY_MISSING_START'
    WHEN a."pendingOdoStage" = 'BACK' AND a."endOdoKm" IS NULL THEN 'CAR_PENDING_BACK_MISSING_END'
    WHEN EXISTS (
      SELECT 1 FROM audit_logs l
      WHERE l.action = 'CAR_ODOMETER_REJECTED'
        AND l."recordId" = a."requestId"::text
        AND ((l."newValue"->>'stage' = 'READY' AND a."startOdoKm" IS NULL)
          OR (l."newValue"->>'stage' = 'BACK' AND a."endOdoKm" IS NULL))
        AND NOT EXISTS (
          SELECT 1 FROM audit_logs l2
          WHERE l2."recordId" = l."recordId"
            AND l2.action IN ('CAR_ODOMETER_RECORDED', 'CAR_ODOMETER_CORRECTED')
            AND (l2."newValue"->>'stage') = (l."newValue"->>'stage')
            AND l2."createdAt" > l."createdAt"
        )
    ) THEN 'CAR_REJECTED_NOT_CORRECTED'
    WHEN r.status = 'COMPLETED' AND (
      (a."startOdoKm" IS NULL AND NOT EXISTS (
        SELECT 1 FROM car_trips ts WHERE ts."assignmentId" = a.id AND ts."startMileage" IS NOT NULL
      ))
      OR (a."endOdoKm" IS NULL AND NOT EXISTS (
        SELECT 1 FROM car_trips te WHERE te."assignmentId" = a.id AND te."endMileage" IS NOT NULL
      ))
    ) THEN 'CAR_COMPLETED_MISSING_READING'
    WHEN r.status = 'IN_PROGRESS' AND a."startOdoKm" IS NULL AND a."pendingOdoStage" IS NULL THEN 'CAR_IN_PROGRESS_MISSING_DEPARTURE'
    ELSE 'CAR_ODOMETER_ISSUE'
  END`;
}
