/**
 * Phase 2C / Q18 — one driver, one live trip.
 *
 * A live trip = an unreleased assignment without Back at Office on a request
 * that is still open (Noted / Ready / Departed / active), even when the trip
 * windows do not overlap. Same shared/convoy group is exempt; a different
 * group still blocks. Used by assign() (pre-check + tx re-check), the Telegram
 * driver picker and the Phase 3D runtime Ready/Back/odometer guards.
 */
export type LiveAssignmentRow = {
  id?: string;
  driverId?: string | null;
  request?: { docNumber?: string | null; carRequest?: { sharedTripId?: string | null } | null } | null;
};

import { openReturnLegWhere } from './overdue.util';

export async function driverLiveAssignment(
  client: any,
  driverId: string,
  opts: { excludeRequestId?: string; sharedTripId?: string | null } = {},
): Promise<LiveAssignmentRow | null> {
  if (!client?.carAssignment?.findMany) return null; // minimal test doubles
  const rows = await client.carAssignment.findMany({
    where: {
      driverId,
      releasedAt: null,
      driverBackAtOfficeAt: null,
      request: {
        status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] },
        ...(opts.excludeRequestId ? { id: { not: opts.excludeRequestId } } : {}),
      },
    },
    select: {
      id: true,
      driverId: true,
      request: { select: { docNumber: true, carRequest: { select: { sharedTripId: true } } } },
    },
  });
  const live = rows.find((r: LiveAssignmentRow) => !(opts.sharedTripId && r.request?.carRequest?.sharedTripId === opts.sharedTripId));
  if (live) return live;
  // Plan §23: a driver returning the old car of a swap is still busy
  const legTable = client?.carTripLeg;
  if (typeof legTable?.findFirst !== 'function') return null;
  try {
    const leg = await legTable.findFirst({
      where: {
        driverId,
        ...openReturnLegWhere,
        ...(opts.excludeRequestId ? { requestId: { not: opts.excludeRequestId } } : {}),
      },
      select: { id: true, status: true, driverBackAtOfficeAt: true, request: { select: { docNumber: true, carRequest: { select: { sharedTripId: true } } } } },
    });
    if (!leg || leg.status !== 'RETURNING' || leg.driverBackAtOfficeAt != null) return null;
    if (opts.sharedTripId && leg.request?.carRequest?.sharedTripId === opts.sharedTripId) return null;
    return { id: leg.id, driverId, request: leg.request };
  } catch {
    return { driverId, request: { docNumber: 'returning leg' } };
  }
}
