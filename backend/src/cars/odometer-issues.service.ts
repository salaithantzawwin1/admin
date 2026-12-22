import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { KILO_NUDGE_AFTER_MS } from './odometer-files';

export interface OdometerIssueSummary {
  count: number;
  olderCount: number;
}

/**
 * Dashboard odometer alerts: only readings the desk can still resolve.
 *
 * Car: a completed trip missing its departure/return kilometre, a driver photo
 * still waiting on a rejected number, or a rejected reading with no later
 * recorded/corrected value for that stage.
 *
 * Ferry: a non-cancelled trip with an unresolved rejected reading, an open trip
 * missing its departure reading, or a closed trip missing either reading.
 *
 * `count` is only trips from the last 30 days; older unresolved trips are
 * reported separately as `olderCount`.
 */
@Injectable()
export class OdometerIssuesService {
  constructor(private prisma: PrismaService) {}

  async carSummary(): Promise<OdometerIssueSummary> {
    // Keep the WHERE branches in sync with carOdometerIssueRequestIds() in
    // backend/src/workflow/workflow.service.ts (dashboard count = list filter).
    const rows = await this.prisma.$queryRaw<Array<{ count: number; olderCount: number }>>`
      WITH issues AS (
        SELECT DISTINCT a.id,
          COALESCE(a."endOdoAt", a."driverBackAtOfficeAt", cr."endDate", a."assignedAt", r."createdAt") AS trip_date
        FROM car_assignments a
        JOIN request_documents r ON r.id = a."requestId"
        LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
        WHERE r."docType" = 'CAR_REQUEST'
          AND (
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
          )
      )
      SELECT
        COUNT(*) FILTER (WHERE trip_date >= NOW() - INTERVAL '30 days')::int AS count,
        COUNT(*) FILTER (WHERE trip_date < NOW() - INTERVAL '30 days')::int AS "olderCount"
      FROM issues
    `;
    return {
      count: Number(rows[0]?.count ?? 0),
      olderCount: Number(rows[0]?.olderCount ?? 0),
    };
  }

  async ferrySummary(): Promise<OdometerIssueSummary> {
    const rows = await this.prisma.$queryRaw<Array<{ count: number; olderCount: number }>>`
      WITH issues AS (
        SELECT f.id,
          COALESCE(f."endedAt", f."startedAt") AS trip_date
        FROM ferry_trips f
        WHERE f.status <> 'CANCELLED'
          AND (
            (f.status = 'CLOSED' AND (f."startOdoKm" IS NULL OR f."endOdoKm" IS NULL))
            OR (f.status = 'OPEN' AND f."startOdoKm" IS NULL)
            OR (f."rejectedOdoStage" IS NOT NULL AND f."rejectedOdoResolvedAt" IS NULL)
          )
      )
      SELECT
        COUNT(*) FILTER (WHERE trip_date >= NOW() - INTERVAL '30 days')::int AS count,
        COUNT(*) FILTER (WHERE trip_date < NOW() - INTERVAL '30 days')::int AS "olderCount"
      FROM issues
    `;
    return {
      count: Number(rows[0]?.count ?? 0),
      olderCount: Number(rows[0]?.olderCount ?? 0),
    };
  }
}
