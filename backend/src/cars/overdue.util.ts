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

/** True when the ride already started (even if before its requested start time). */
export function isAssignmentStarted(a: any): boolean {
  if (!a) return false;
  if (a.trip?.status === 'STARTED' || a.departedAt != null) return true;
  return isOutOnRoad(a);
}


/** Default grace after the effective return end before a live ride reads overdue.
 *  Configurable in system_settings under STALE_RETURN_AFTER_KEY (minutes). */
export const DEFAULT_STALE_RETURN_AFTER_MINUTES = 240;
export const STALE_RETURN_AFTER_KEY = 'car.stale_return_after_minutes';

/** Future-assigned driver trip card: send this long before the requested start. */
export const DRIVER_CARD_LEAD_MS = 20 * 60 * 1000;

/** True when the driver's trip card is due now (within 20 min of start, or already started). */
export function isDriverCardDue(startDate?: unknown, now = Date.now()): boolean {
  if (!startDate) return true;
  const d = startDate instanceof Date ? startDate : new Date(String(startDate));
  const t = d.getTime();
  return Number.isNaN(t) || t <= now + DRIVER_CARD_LEAD_MS;
}

/** A valid Date from a Date/string/null value, or null. */
function validReturnDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * W7 — ONE effective return end: latest of the planned end, the driver ETA
 * (`estimatedReturnAt`) and the requester delay (`requesterDelayUntil`).
 * The same helper is used by CarsService conflict checks, TripRemindersService
 * shared-group plans and the Fleet/CarPanel server overdue flag.
 */
export function effectiveReturnEnd(
  plannedEnd?: unknown,
  estimatedReturnAt?: unknown,
  requesterDelayUntil?: unknown,
): Date | null {
  let end = validReturnDate(plannedEnd);
  for (const extra of [estimatedReturnAt, requesterDelayUntil]) {
    const d = validReturnDate(extra);
    if (d && (!end || d > end)) end = d;
  }
  return end;
}

/** Read the configurable stale-return threshold directly from system_settings. */
export async function staleReturnAfterMinutes(db: any): Promise<number> {
  try {
    const findUnique = db?.systemSetting?.findUnique;
    if (typeof findUnique !== 'function') return DEFAULT_STALE_RETURN_AFTER_MINUTES;
    const row = await findUnique.call(db.systemSetting, { where: { key: STALE_RETURN_AFTER_KEY } });
    const n = row?.value == null ? NaN : Number(JSON.parse(row.value));
    if (Number.isFinite(n) && n >= 0 && n <= 1440) return Math.round(n);
  } catch {
    /* use the default below */
  }
  return DEFAULT_STALE_RETURN_AFTER_MINUTES;
}

/**
 * Resolve the configurable stale-return threshold from TimetableService.
 * Falls back to the 4-hour default when the setting or service is missing
 * (unit-test doubles pass `{}` as the timetable).
 */
export async function staleReturnAfterMinutesFrom(timetable: unknown): Promise<number> {
  try {
    const read = (timetable as { staleReturnAfterMinutes?: () => Promise<number> } | null | undefined)?.staleReturnAfterMinutes;
    if (typeof read === 'function') {
      const n = Number(await read.call(timetable));
      if (Number.isFinite(n) && n >= 0) return Math.round(n);
    }
  } catch {
    /* use the default below */
  }
  return DEFAULT_STALE_RETURN_AFTER_MINUTES;
}

type SharedGroupReturnRow = {
  plannedEnd: Date | null;
  estimatedReturnAt: Date | null;
  requesterDelayUntil: Date | null;
};

/** Live shared-group peers' planned end, ETA and requester delay for the W7 flag. */
async function loadSharedGroupReturnRows(db: any, sharedTripId: string): Promise<SharedGroupReturnRow[]> {
  if (!sharedTripId) return [];
  const table: any = (db as any)?.carAssignment;
  const findMany = table?.findMany;
  if (typeof findMany !== 'function') return [];
  try {
    const rows = await findMany.call(table, {
      where: {
        releasedAt: null,
        driverBackAtOfficeAt: null,
        request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: { in: [sharedTripId] } } },
      },
      select: {
        estimatedReturnAt: true,
        requesterDelayUntil: true,
        request: { select: { carRequest: { select: { endDate: true } } } },
      },
    });
    return (Array.isArray(rows) ? rows : []).map((r: any) => {
      const cr = r?.request?.carRequest ?? r?.carRequest ?? null;
      return {
        plannedEnd: validReturnDate(cr?.endDate),
        estimatedReturnAt: validReturnDate(r?.estimatedReturnAt),
        requesterDelayUntil: validReturnDate(r?.requesterDelayUntil),
      };
    });
  } catch {
    return [];
  }
}

/**
 * W7 — ONE server overdue-return verdict for a live assignment.
 * - live: nothing released, no Back tap, no end odometer;
 * - departed: out-on-road evidence or a STARTED trip (the CAR-0105 case);
 * - effective end: planned end vs driver ETA vs requester delay, widened to
 *   the shared group's latest live end;
 * - overdue only after now reaches effective end + the configurable threshold
 *   (default 240 minutes). Returning old legs are handled separately by callers.
 */
export async function resolveReturnOverdue(
  db: any,
  row: any,
  opts: {
    plannedEnd?: unknown;
    sharedTripId?: string | null;
    now?: Date;
    staleAfterMinutes?: number;
  } = {},
): Promise<{ overdueReturn: boolean; effectiveReturnAt: Date | null }> {
  const now = opts.now ?? new Date();
  const threshold = Number.isFinite(opts.staleAfterMinutes)
    ? Math.max(0, Number(opts.staleAfterMinutes))
    : DEFAULT_STALE_RETURN_AFTER_MINUTES;
  const cr = row?.request?.carRequest ?? row?.carRequest ?? null;
  const plannedEnd = opts.plannedEnd ?? cr?.endDate;
  const sharedTripId = opts.sharedTripId ?? cr?.sharedTripId ?? null;
  const live = !!row && row.releasedAt == null && row.driverBackAtOfficeAt == null && row.endOdoAt == null;
  const departed = !!row && (isOutOnRoad(row) || row.trip?.status === 'STARTED');
  let effectiveReturnAt = effectiveReturnEnd(plannedEnd, row?.estimatedReturnAt, row?.requesterDelayUntil);
  // Only a live departed ride can be overdue; skip the shared-group query for
  // closed rows and rows that are still waiting at the office.
  if (live && departed && sharedTripId) {
    const groupRows = await loadSharedGroupReturnRows(db, sharedTripId);
    for (const g of groupRows) {
      const end = effectiveReturnEnd(g.plannedEnd, g.estimatedReturnAt, g.requesterDelayUntil);
      if (end && (!effectiveReturnAt || end > effectiveReturnAt)) effectiveReturnAt = end;
    }
  }
  const overdueReturn = !!(
    live &&
    departed &&
    effectiveReturnAt &&
    now.getTime() >= effectiveReturnAt.getTime() + threshold * 60_000
  );
  return { overdueReturn, effectiveReturnAt };
}

/**
 * W2 — shared stale-car verdict for the Telegram photo/capture paths.
 * Uses the same effective end + configurable threshold as Fleet/CarPanel.
 */
export async function resolveStaleCarReturn(
  db: any,
  row: any,
  now: Date = new Date(),
): Promise<{ stale: boolean; effectiveReturnAt: Date | null; doc: string }> {
  const threshold = await staleReturnAfterMinutes(db);
  const res = await resolveReturnOverdue(db, row, { now, staleAfterMinutes: threshold });
  const doc = row?.request?.docNumber ?? row?.carRequest?.docNumber ?? '—';
  return { stale: res.overdueReturn, effectiveReturnAt: res.effectiveReturnAt, doc };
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
