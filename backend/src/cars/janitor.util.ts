import { liveRideWhere, vehicleHasOpenReturnLeg } from './overdue.util';
import { hasOpenFerryTrip } from './ferry-availability.util';

type LoggerLike = { log: (msg: string) => void; warn: (msg: string) => void };

/**
 * Self-heal for vehicles: a car whose DB status still says IN_USE but which has
 * no live claim on it is physically back in the pool. Exported so the janitor
 * cron and tests share one implementation. Never throws.
 */
export async function renormalizeVehicleStatuses(prisma: any, logger?: LoggerLike) {
  try {
    const now = new Date();
    const inUse = await prisma.vehicle.findMany({
      where: { status: 'IN_USE' },
      select: {
        id: true, vehicleNo: true,
        carRequests: { where: { request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never } } }, select: { startDate: true, endDate: true } },
        // a held ride is live too: releasedAt/back/return are all empty and the
        // sweep already excluded a STARTED trip, so without the ride-evidence
        // arm this self-heal would free the held car every 30 minutes (and log
        // a VEHICLE_AUTO_FREED for it). The predicate is imported, not copied:
        // the armed READY capture (P1-1) has to arrive here with the rest.
        assignments: {
          where: liveRideWhere,
          select: { id: true },
        },
      },
    });
    for (const v of inUse) {
      const hasLive = v.carRequests.some((b: any) => new Date(b.endDate) >= now) || v.assignments.length > 0;
      // A car out on an OPEN ferry trip is physically in use — the car-flow
      // self-heal used to flip it AVAILABLE while the ferry still held it.
      const onFerry = !hasLive && (await hasOpenFerryTrip(prisma, v.id));
      const returning = !hasLive && (await vehicleHasOpenReturnLeg(prisma, v.id));
      if (!hasLive && !onFerry && !returning) {
        await prisma.vehicle.update({ where: { id: v.id }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        await prisma.auditLog.create({
          data: { action: 'VEHICLE_AUTO_FREED', module: 'CARS', recordId: v.id, newValue: { reason: 'Status said IN_USE with no live booking/trip — renormalized by janitor cron' } },
        }).catch(() => undefined);
        logger?.log(`renormalized vehicle ${v.vehicleNo} IN_USE → AVAILABLE (no live booking/trip)`);
      }
    }
  } catch (e) {
    logger?.warn(`renormalizeVehicleStatuses failed: ${(e as Error).message}`);
  }
}

/**
 * Self-heal for shared-trip stamps: a group left with one member loses its
 * stamp so the panel stops badging a plain booking as shared.
 */
export async function pruneOrphanSharedGroups(prisma: any, logger?: LoggerLike) {
  try {
    const groups = await prisma.carRequest.groupBy({
      by: ['sharedTripId'],
      where: { sharedTripId: { not: null } },
      _count: { _all: true },
    });
    const lone = groups
      .filter((g: any) => g._count._all === 1 && g.sharedTripId)
      .map((g: any) => g.sharedTripId as string);
    if (lone.length === 0) return;
    const cleared = await prisma.carRequest.updateMany({
      where: { sharedTripId: { in: lone } },
      data: { sharedTripId: null },
    });
    logger?.log(`cleared ${cleared.count} orphaned shared-trip stamp(s) (group left with one member)`);
  } catch (e) {
    logger?.warn(`pruneOrphanSharedGroups failed: ${(e as Error).message}`);
  }
}
