import { openReturnLegWhere, outOnRoadWhere } from './overdue.util';

/**
 * Driver double-booking guard — one driver, two cars, overlapping windows.
 * Standalone so tests and services share the exact same query.
 */
export async function findDriverClash(
  prisma: any,
  driverId: string,
  window: { start: Date; end: Date },
  opts: { excludeRequestId?: string; sharedTripId?: string | null } = {},
): Promise<any> {
  const hit = await prisma.carRequest.findFirst({
    where: {
      driverId,
      ...(opts.excludeRequestId ? { requestId: { not: opts.excludeRequestId } } : {}),
      status: 'IN_PROGRESS',
      assignment: { releasedAt: null, driverBackAtOfficeAt: null },
      startDate: { lt: window.end },
      OR: [
        { endDate: { gt: window.start } },
        { assignment: { estimatedReturnAt: { gt: window.start } } },
        { assignment: { requesterDelayUntil: { gt: window.start } } },
        // provably still out: no return on the ride at all, so no window of it
        // can be trusted to be free (a departed ride always starts before `end`)
        { assignment: outOnRoadWhere },
      ],
    },
    orderBy: { startDate: 'asc' },
    select: {
      startDate: true,
      endDate: true,
      sharedTripId: true,
      request: { select: { docNumber: true } },
      assignment: { select: { estimatedReturnAt: true, requesterDelayUntil: true } },
    },
  });
  // convoy members share one driver on purpose — a same-group row is not a clash
  if (hit && opts.sharedTripId && hit.sharedTripId === opts.sharedTripId) return null;
  if (hit) return hit;
  // Plan §23: an old driver is still bringing the old car back
  const legTable = prisma?.carTripLeg;
  if (typeof legTable?.findFirst !== 'function') return null;
  try {
    const leg = await legTable.findFirst({
      where: {
        driverId,
        ...openReturnLegWhere,
        ...(opts.excludeRequestId ? { requestId: { not: opts.excludeRequestId } } : {}),
      },
      select: { status: true, driverBackAtOfficeAt: true, departedAt: true, assignedAt: true, request: { select: { docNumber: true } } },
    });
    if (!leg || leg.status !== 'RETURNING' || leg.driverBackAtOfficeAt != null) return null;
    const at = leg.departedAt ?? leg.assignedAt ?? new Date();
    return { startDate: at, endDate: at, sharedTripId: null, request: leg.request, assignment: null };
  } catch {
    return {
      startDate: new Date(0), endDate: new Date(0), sharedTripId: null,
      request: { docNumber: 'returning leg' }, assignment: null,
    };
  }
}
