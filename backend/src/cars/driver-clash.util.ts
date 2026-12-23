import { outOnRoadWhere } from './overdue.util';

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
  return hit;
}
