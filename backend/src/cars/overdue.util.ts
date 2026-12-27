/**
 * Ride evidence — the ONE definition of "the car left the office and has not
 * been closed out" (docs/OVERDUE_RETURN_GUARD_PLAN.md, Step 1).
 *
 * Tap state is not physical state. A driver who tapped Ready and never tapped
 * "🏁 Back at Office" used to be auto-completed 15 minutes after the planned
 * end while still on the road (CAR-202611-0039), freeing the car for the next
 * requester. Every reader — the janitor, the two fleet badges, the conflict
 * check and the assign pickers — imports these so the arms cannot drift.
 */

/**
 * Prisma filter for assignments whose ride is still out: nothing released, no
 * Back tap, no return reading, and proof the car left (Ready tap, or a departure
 * km with its timestamp — `startOdoKm` is the number, `startOdoAt` the capture
 * time, and captureOdometer writes both).
 *
 * Since the kilo gate (2026-12) a Ready tap no longer stamps `driverArrivedAt`:
 * it ARMS a capture (`pendingOdoStage = 'READY'`) and the stamp lands when the
 * photo and the number do. A car whose driver tapped Ready is therefore already
 * on the road — without this arm the janitor freed it at window end while the
 * driver was driving (audit P1-1). `BACK` is never evidence of being out: it is
 * the return tap, so only READY counts.
 */
export const outOnRoadWhere = {
  releasedAt: null,
  driverBackAtOfficeAt: null,
  endOdoAt: null,
  OR: [
    { startOdoKm: { not: null } },
    { startOdoAt: { not: null } },
    { driverArrivedAt: { not: null } },
    { pendingOdoStage: 'READY' },
  ],
};

/**
 * Every assignment that holds a car or driver right now: a STARTED trip (the
 * mileage close-out is still open) OR a ride that is provably out (above). The
 * fleet/requester badges and the busy-driver lists looked at STARTED trips
 * only, so a held car read AVAILABLE and was offered for a new trip.
 */
export const liveRideWhere = {
  releasedAt: null,
  OR: [{ trip: { status: 'STARTED' as const } }, outOnRoadWhere],
};

/**
 * A live assignment whose ride was never started: departure recorded, no return
 * yet — the janitor's hold. This is the non-STARTED half of `liveRideWhere`, so
 * every reader agrees on which live rows are holds and which are plain trips.
 */
export function isHeldRide(a: { trip: { status: string } | null }): boolean {
  return a.trip?.status !== 'STARTED';
}

/** The same rule for an assignment row that is already loaded. */
export function isOutOnRoad(a: {
  releasedAt: Date | null;
  driverBackAtOfficeAt: Date | null;
  endOdoAt: Date | null;
  startOdoKm: number | null;
  startOdoAt: Date | null;
  driverArrivedAt: Date | null;
  /** an armed READY capture is the Ready tap — see outOnRoadWhere */
  pendingOdoStage?: string | null;
}): boolean {
  if (a.releasedAt != null || a.driverBackAtOfficeAt != null || a.endOdoAt != null) return false;
  return (
    a.startOdoKm != null ||
    a.startOdoAt != null ||
    a.driverArrivedAt != null ||
    a.pendingOdoStage === 'READY'
  );
}


import { isActiveLegStatus, RETURNING_LEG_STATUS } from './leg-model';

/**
 * Plan §23 Phase A — open RETURNING leg (post-departure vehicle+driver swap).
 *
 * After a swap the old car + old driver leave the assignment projection
 * (`CarAssignment.vehicleId/driverId` and `CarRequest.vehicleId/driverId` point
 * at the new leg), so busy/out/free readers must also ask the leg table. A leg
 * is "open returning" while its status is RETURNING and it has no Back at
 * Office yet. `RETURNING` is deliberately NOT in ACTIVE_LEG_STATUSES so the
 * partial unique index still allows only one active leg per request.
 */
export const openReturnLegWhere = {
  status: RETURNING_LEG_STATUS,
  driverBackAtOfficeAt: null,
};

/** The same rule for a leg row that is already loaded. */
export function isOpenReturnLeg(
  leg: { status?: string | null; driverBackAtOfficeAt?: Date | null } | null | undefined,
): boolean {
  return !!leg && leg.status === RETURNING_LEG_STATUS && leg.driverBackAtOfficeAt == null;
}

type LegLookup = { carTripLeg?: { findFirst?: (args: unknown) => PromiseLike<unknown> } };

async function hasOpenReturnLeg(
  db: LegLookup | null | undefined,
  where: Record<string, unknown>,
): Promise<boolean> {
  const table: any = db?.carTripLeg;
  const findFirst = table?.findFirst;
  if (typeof findFirst !== 'function') return false; // minimal test doubles: no leg table
  try {
    const row = await findFirst.call(table, {
      where: { ...where, ...openReturnLegWhere },
      select: { id: true, status: true, driverBackAtOfficeAt: true },
    });
    return isOpenReturnLeg(row as any);
  } catch {
    // conservative: never free a car or driver when the leg lookup failed
    return true;
  }
}

type OpenReturnLegOpts = { excludeRequestId?: string; excludeLegId?: string };

/** True when this vehicle still has an old leg on the way back to the office. */
export function vehicleHasOpenReturnLeg(
  db: LegLookup | null | undefined,
  vehicleId: string | null | undefined,
  opts: OpenReturnLegOpts = {},
): Promise<boolean> {
  if (!vehicleId) return Promise.resolve(false);
  const where: Record<string, unknown> = { vehicleId };
  if (opts.excludeRequestId) where.requestId = { not: opts.excludeRequestId };
  if (opts.excludeLegId) where.id = { not: opts.excludeLegId };
  return hasOpenReturnLeg(db, where);
}

/** True when this driver still has an old leg on the way back to the office. */
export function driverHasOpenReturnLeg(
  db: LegLookup | null | undefined,
  driverId: string | null | undefined,
  opts: OpenReturnLegOpts = {},
): Promise<boolean> {
  if (!driverId) return Promise.resolve(false);
  const where: Record<string, unknown> = { driverId };
  if (opts.excludeRequestId) where.requestId = { not: opts.excludeRequestId };
  if (opts.excludeLegId) where.id = { not: opts.excludeLegId };
  return hasOpenReturnLeg(db, where);
}

/** True when this request still has an old leg (RETURNING) open. */
export function requestHasOpenReturnLeg(
  db: LegLookup | null | undefined,
  requestId: string | null | undefined,
  opts: { excludeLegId?: string } = {},
): Promise<boolean> {
  if (!requestId) return Promise.resolve(false);
  const where: Record<string, unknown> = { requestId };
  if (opts.excludeLegId) where.id = { not: opts.excludeLegId };
  return hasOpenReturnLeg(db, where);
}

async function openReturnLegFieldValues(db: any, field: 'vehicleId' | 'driverId'): Promise<string[]> {
  const table: any = db?.carTripLeg;
  const findMany = table?.findMany;
  if (typeof findMany !== 'function') return [];
  try {
    const rows = await findMany.call(table, {
      where: openReturnLegWhere,
      select: { [field]: true, status: true, driverBackAtOfficeAt: true },
    });
    return [...new Set((rows ?? []).filter(isOpenReturnLeg).map((r: any) => r?.[field]).filter(Boolean))] as string[];
  } catch {
    return [];
  }
}

/** Vehicles that still have an old leg on the way back to the office. */
export function openReturnLegVehicleIds(db: LegLookup | null | undefined): Promise<string[]> {
  return openReturnLegFieldValues(db, 'vehicleId');
}

/** Drivers who still have an old leg on the way back to the office. */
export function openReturnLegDriverIds(db: LegLookup | null | undefined): Promise<string[]> {
  return openReturnLegFieldValues(db, 'driverId');
}

/**
 * Plan §23 recovery states for a request with an open RETURNING leg:
 *  - 'none': no old leg returning
 *  - 'swap': normal swap — old leg RETURNING + another active leg open
 *  - 'orphan': old leg RETURNING but no active leg was opened (partial/failed
 *    swap). reassign() may retry and open the missing leg.
 */
export type ReturningLegState = 'none' | 'swap' | 'orphan';

export async function requestReturningLegState(
  db: LegLookup | null | undefined,
  requestId: string | null | undefined,
): Promise<ReturningLegState> {
  if (!requestId) return 'none';
  const table: any = db?.carTripLeg;
  const findMany = table?.findMany;
  if (typeof findMany !== 'function') return 'none';
  try {
    const rows = await findMany.call(table, {
      where: { requestId },
      select: { id: true, status: true, driverBackAtOfficeAt: true },
    });
    if (!Array.isArray(rows)) return 'none';
    const open = rows.filter(isOpenReturnLeg);
    if (open.length === 0) return 'none';
    const hasActive = rows.some((l: any) => l && !open.includes(l) && isActiveLegStatus(l.status));
    return hasActive ? 'swap' : 'orphan';
  } catch {
    return 'swap'; // conservative: lookup failed — keep the normal in-progress guard
  }
}

/** Open RETURNING legs, newest first; safe on minimal test doubles. */
export async function openReturnLegs(
  db: any,
  where: Record<string, unknown> = {},
  select?: Record<string, unknown>,
): Promise<any[]> {
  const table: any = db?.carTripLeg;
  const findMany = table?.findMany;
  if (typeof findMany !== 'function') return [];
  try {
    const rows = await findMany.call(table, {
      where: { ...where, ...openReturnLegWhere },
      orderBy: { assignedAt: 'desc' },
      ...(select ? { select: { ...select, status: true, driverBackAtOfficeAt: true } } : {}),
    });
    return Array.isArray(rows) ? rows.filter(isOpenReturnLeg) : [];
  } catch {
    return [];
  }
}
