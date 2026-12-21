import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';

export interface OdometerIssueSummary {
  count: number;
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
 */
@Injectable()
export class OdometerIssuesService {
  constructor(private prisma: PrismaService) {}

  async carSummary(): Promise<OdometerIssueSummary> {
    const rows = await this.prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(DISTINCT a.id)::int AS count
      FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      WHERE (r.status = 'COMPLETED' AND (a."startOdoKm" IS NULL OR a."endOdoKm" IS NULL))
         OR (a."pendingOdoStage" = 'READY' AND a."startOdoKm" IS NULL)
         OR (a."pendingOdoStage" = 'BACK' AND a."endOdoKm" IS NULL)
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
    `;
    return { count: Number(rows[0]?.count ?? 0) };
  }

  async ferrySummary(): Promise<OdometerIssueSummary> {
    const rows = await this.prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS count
      FROM ferry_trips f
      WHERE f.status <> 'CANCELLED'
        AND (
          (f.status = 'CLOSED' AND (f."startOdoKm" IS NULL OR f."endOdoKm" IS NULL))
          OR (f.status = 'OPEN' AND f."startOdoKm" IS NULL)
          OR (f."rejectedOdoStage" IS NOT NULL AND f."rejectedOdoResolvedAt" IS NULL)
        )
    `;
    return { count: Number(rows[0]?.count ?? 0) };
  }
}
