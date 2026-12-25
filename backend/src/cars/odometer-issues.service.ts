import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';
import { PrismaService } from '../prisma/prisma.module';
import { legModelEnabled } from './leg-model';
import {
  CAR_ISSUE_CLOSED_STATUSES,
  CAR_ISSUE_REASON_LABELS,
  CAR_ISSUE_STATUSES,
  CarIssueStatus,
  carIssueBaseSql,
  carIssueNotClosedSql,
  carIssueReasonSql,
  carIssueTripDateSql,
} from './odometer-issues.sql';

export interface OdometerIssueSummary {
  count: number;
  olderCount: number;
}

export interface CarIssueMeta {
  requestId: string;
  issueReason: string;
  reasonLabel: string;
  status: CarIssueStatus;
  ownerId: string | null;
  ownerName: string | null;
  reason: string | null;
  updatedByUsername: string | null;
  updatedAt: string | null;
  resolvedAt: string | null;
}

export interface UpdateCarIssueInput {
  status?: string;
  ownerId?: string | null;
  reason?: string | null;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function issueError(status: number, code: string, message: string): HttpException {
  return new HttpException({ code, message }, status);
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeMeta(row: any): CarIssueMeta {
  const issueReason = String(row.issueReason || 'CAR_ODOMETER_ISSUE');
  return {
    requestId: String(row.requestId),
    issueReason,
    reasonLabel: CAR_ISSUE_REASON_LABELS[issueReason] ?? CAR_ISSUE_REASON_LABELS.CAR_ODOMETER_ISSUE,
    status: (row.status || 'OPEN') as CarIssueStatus,
    ownerId: row.ownerId ?? null,
    ownerName: row.ownerName ?? null,
    reason: row.reason ?? null,
    updatedByUsername: row.updatedByUsername ?? null,
    updatedAt: isoOrNull(row.updatedAt),
    resolvedAt: isoOrNull(row.resolvedAt),
  };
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
 * reported separately as `olderCount`. Resolved/dismissed car issues are kept
 * out of both counts.
 */
@Injectable()
export class OdometerIssuesService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async carSummary(): Promise<OdometerIssueSummary> {
    // Keep the WHERE branches in sync with carOdometerIssueRequestIds() in
    // backend/src/workflow/workflow.service.ts (dashboard count = list filter).
    // Both use the shared SQL in odometer-issues.sql.ts.
    const useLeg = await legModelEnabled(this.prisma);
    const rows = await this.prisma.$queryRaw<Array<{ count: number; olderCount: number }>>`
      WITH issues AS (
        SELECT DISTINCT a.id,
          ${carIssueTripDateSql(useLeg)} AS trip_date
        FROM car_assignments a
        JOIN request_documents r ON r.id = a."requestId"
        LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
        LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
        WHERE r."docType" = 'CAR_REQUEST'
          AND ${carIssueBaseSql(useLeg)}
          AND ${carIssueNotClosedSql()}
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

  /**
   * Workflow metadata for the rows visible on the Car Requests issue list:
   * computed reason, status, owner and the latest reason note. Resolved and
   * dismissed rows are included so the "Show closed" view can reopen them.
   */
  async carMeta(requestIds: string[]): Promise<{ items: CarIssueMeta[] }> {
    const ids = Array.from(
      new Set((requestIds || []).map((id) => String(id || '').trim()).filter((id) => UUID_RE.test(id))),
    ).slice(0, 100);
    if (ids.length === 0) return { items: [] };
    const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
    const useLeg = await legModelEnabled(this.prisma);
    const rows = await this.prisma.$queryRaw<Array<any>>`
      SELECT DISTINCT ON (a."requestId")
        a."requestId"::text AS "requestId",
        ${carIssueReasonSql(useLeg)} AS "issueReason",
        COALESCE(s.status, 'OPEN') AS status,
        s."ownerId"::text AS "ownerId",
        u."fullName" AS "ownerName",
        s.reason AS reason,
        s."updatedByUsername" AS "updatedByUsername",
        s."updatedAt" AS "updatedAt",
        s."resolvedAt" AS "resolvedAt"
      FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
      LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
      LEFT JOIN odometer_issue_states s
        ON s."issueType" = 'CAR' AND s."issueKey" = a."requestId"
      LEFT JOIN users u ON u.id = s."ownerId"
      WHERE r."docType" = 'CAR_REQUEST'
        AND a."requestId" IN (${idList})
        AND ${carIssueBaseSql(useLeg)}
      ORDER BY a."requestId", ${carIssueTripDateSql(useLeg)} DESC
    `;
    return { items: rows.map(normalizeMeta) };
  }

  /**
   * Resolve / dismiss / assign an owner / reopen one car odometer issue.
   * The state row and its audit entry commit together: if the audit write
   * fails the state change is rolled back and the caller gets a 500 code.
   */
  async updateCarIssue(requestId: string, input: UpdateCarIssueInput, actor: Actor): Promise<CarIssueMeta> {
    const requestUuid = String(requestId || '').trim();
    if (!UUID_RE.test(requestUuid)) {
      throw issueError(HttpStatus.NOT_FOUND, 'ODO_ISSUE_NOT_FOUND', 'No odometer issue matches this request');
    }
    const useLeg = await legModelEnabled(this.prisma);
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Serialize concurrent edits of one issue so the audit trail sees each change.
        await tx.$queryRaw`SELECT id FROM request_documents WHERE id = ${requestUuid}::uuid FOR UPDATE`;

        const issueRows = await tx.$queryRaw<Array<{ issueReason: string }>>`
          SELECT ${carIssueReasonSql(useLeg)} AS "issueReason"
          FROM car_assignments a
          JOIN request_documents r ON r.id = a."requestId"
          LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
          LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
          WHERE a."requestId" = ${requestUuid}::uuid
            AND r."docType" = 'CAR_REQUEST'
            AND ${carIssueBaseSql(useLeg)}
          LIMIT 1
        `;
        if (issueRows.length === 0) {
          throw issueError(HttpStatus.NOT_FOUND, 'ODO_ISSUE_NOT_FOUND', 'No odometer issue matches this request');
        }
        const issueReason = String(issueRows[0].issueReason || 'CAR_ODOMETER_ISSUE');

        const existing: any = await tx.odometerIssueState.findUnique({
          where: { issueType_issueKey: { issueType: 'CAR', issueKey: requestUuid } },
        });
        const oldStatus = String(existing?.status || 'OPEN') as CarIssueStatus;

        let nextStatus: CarIssueStatus = oldStatus;
        if (input.status !== undefined) {
          const raw = String(input.status || '').trim().toUpperCase();
          if (!(CAR_ISSUE_STATUSES as readonly string[]).includes(raw)) {
            throw issueError(HttpStatus.BAD_REQUEST, 'ODO_ISSUE_INVALID_STATUS', 'Pick a valid issue status');
          }
          nextStatus = raw as CarIssueStatus;
        }

        const ownerProvided = Object.prototype.hasOwnProperty.call(input, 'ownerId');
        const rawOwner = ownerProvided ? input.ownerId : existing?.ownerId ?? null;
        if (rawOwner !== null && rawOwner !== undefined && !UUID_RE.test(String(rawOwner))) {
          throw issueError(HttpStatus.BAD_REQUEST, 'ODO_ISSUE_OWNER_INVALID', 'Pick an active user as owner');
        }
        const nextOwnerId = rawOwner ? String(rawOwner) : null;

        const note = input.reason !== undefined && input.reason !== null ? String(input.reason).trim() : '';
        if (note.length > 500 || (note.length > 0 && note.length < 2)) {
          throw issueError(HttpStatus.BAD_REQUEST, 'ODO_ISSUE_REASON_INVALID', 'Reason must be 2–500 characters');
        }
        const closing = (CAR_ISSUE_CLOSED_STATUSES as readonly string[]).includes(nextStatus);
        const enteringClosed = closing && oldStatus !== nextStatus;
        if (enteringClosed && note.length < 2) {
          throw issueError(
            HttpStatus.BAD_REQUEST,
            'ODO_ISSUE_REASON_REQUIRED',
            'Add a reason of 2–500 characters to resolve or dismiss this issue',
          );
        }
        const nextReason = note.length >= 2 ? note : existing?.reason ?? null;

        const ownerIds = [existing?.ownerId, nextOwnerId].filter((id): id is string => !!id);
        const owners: any[] = ownerIds.length
          ? await tx.user.findMany({
              where: { id: { in: ownerIds } },
              select: { id: true, fullName: true, status: true },
            })
          : [];
        const ownerById = new Map(owners.map((u: any) => [u.id, u]));
        if (nextOwnerId) {
          const chosen: any = ownerById.get(nextOwnerId);
          if (!chosen || chosen.status !== 'ACTIVE') {
            throw issueError(HttpStatus.BAD_REQUEST, 'ODO_ISSUE_OWNER_INVALID', 'Pick an active user as owner');
          }
        }
        const oldOwnerName = existing?.ownerId ? ownerById.get(existing.ownerId)?.fullName ?? null : null;
        const newOwnerName = nextOwnerId ? ownerById.get(nextOwnerId)?.fullName ?? null : null;

        const now = new Date();
        const resolvedAt = closing
          ? existing &&
            (CAR_ISSUE_CLOSED_STATUSES as readonly string[]).includes(oldStatus) &&
            existing.status === nextStatus &&
            existing.resolvedAt
            ? existing.resolvedAt
            : now
          : null;
        const data = {
          status: nextStatus,
          ownerId: nextOwnerId,
          reason: nextReason,
          updatedById: actor.userId,
          updatedByUsername: actor.username,
          resolvedAt,
        };
        const saved: any = existing
          ? await tx.odometerIssueState.update({ where: { id: existing.id }, data })
          : await tx.odometerIssueState.create({
              data: { issueType: 'CAR', issueKey: requestUuid, ...data },
            });

        const changed: string[] = [];
        if (oldStatus !== nextStatus) changed.push('status');
        if ((existing?.ownerId ?? null) !== nextOwnerId) changed.push('ownerId');
        if ((existing?.reason ?? null) !== nextReason) changed.push('reason');

        await this.audit.log(
          {
            userId: actor.userId,
            username: actor.username,
            action: 'CAR_ODOMETER_ISSUE_UPDATED',
            module: 'CARS',
            recordId: requestUuid,
            oldValue: {
              status: oldStatus,
              ownerId: existing?.ownerId ?? null,
              ownerName: oldOwnerName,
              reason: existing?.reason ?? null,
              issueReason,
            },
            newValue: {
              status: nextStatus,
              ownerId: nextOwnerId,
              ownerName: newOwnerName,
              reason: nextReason,
              issueReason,
              changed,
              stateId: saved.id,
            },
          },
          tx,
          { rethrow: true },
        );

        return normalizeMeta({
          requestId: requestUuid,
          issueReason,
          status: nextStatus,
          ownerId: nextOwnerId,
          ownerName: newOwnerName,
          reason: nextReason,
          updatedById: actor.userId,
          updatedByUsername: actor.username,
          updatedAt: saved.updatedAt,
          resolvedAt: saved.resolvedAt,
        });
      });
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw issueError(HttpStatus.INTERNAL_SERVER_ERROR, 'ODO_ISSUE_UPDATE_FAILED', 'Could not update the odometer issue');
    }
  }
}
