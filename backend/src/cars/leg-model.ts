import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Plan §17.6 Phase 1C — compatibility leg resolver + dual-write sync.
 *
 * Canonical model:
 *  - `car_trip_legs` is the leg history (one row per assignment cycle, seq 1..n).
 *  - `car_assignments` stays the 1:1 active-leg projection/compat row and
 *    `activeLegId` points at the current/latest leg.
 *  - `car_trips` stays the 1:1 active-assignment mirror and `legId` points at
 *    the same leg; trip start/end mileage follows the leg (Q14: leg wins).
 *  - `trip_change_logs` records leg creation, replacement and status changes.
 *
 * Everything here is behind the `car.leg_model` feature flag (system_settings
 * row, or env CAR_LEG_MODEL=1/0 override). Default off: callers behave exactly
 * as before and old code paths stay authoritative. Turning the flag off stops
 * new reads/writes on legs without any schema change.
 */
export type LegStatus =
  | 'ASSIGNED' | 'NOTED' | 'READY' | 'DEPARTED' | 'BACK_AT_OFFICE' | 'WAITING_REPLACEMENT' | 'WAITING_HANDOVER'
  | 'RETURNING'
  | 'COMPLETED' | 'RELEASED' | 'CANCELLED';

export const LEG_FLAG_KEY = 'car.leg_model';
export const ACTIVE_LEG_STATUSES: LegStatus[] = ['ASSIGNED', 'NOTED', 'READY', 'DEPARTED', 'BACK_AT_OFFICE', 'WAITING_REPLACEMENT', 'WAITING_HANDOVER'];
export const TERMINAL_LEG_STATUSES: LegStatus[] = ['COMPLETED', 'RELEASED', 'CANCELLED'];
/**
 * Plan §23 Phase A — old leg of a post-departure vehicle+driver swap, on its
 * way back to the office. Deliberately NOT an active status: the partial
 * unique index keeps at most one active leg per request (the new car/driver),
 * while RETURNING is excluded from that index so the old leg can stay open too.
 */
export const RETURNING_LEG_STATUS: LegStatus = 'RETURNING';
export function isReturningLegStatus(status: string | null | undefined): boolean {
  return status === RETURNING_LEG_STATUS;
}

export const LEG_COPY_FIELDS = [
  'requestId', 'carRequestId', 'vehicleId', 'driverId', 'assignedById', 'assignedAt',
  'tripInstruction', 'releasedAt', 'driverNotedAt', 'driverArrivedAt', 'departedAt', 'driverBackAtOfficeAt',
  'estimatedReturnAt', 'requesterDelayUntil', 'requesterDelayMinutes', 'requesterDelayAskedAt',
  'requesterArrivedAt', 'requesterReadyAt', 'requesterEtaCardSentAt',
  'startOdoKm', 'startOdoPhoto', 'startOdoAt', 'endOdoKm', 'endOdoPhoto', 'endOdoAt',
  'pendingOdoStage', 'pendingOdoPhoto', 'pendingOdoFileId', 'pendingOdoKm', 'pendingOdoAt',
  'odoReadKm', 'odoReadAt', 'odoReadSource', 'odoReadConfidence', 'odoCheckedAt',
  'telegramMessageId',
] as const;

export type LegSyncOpts = {
  actorId?: string | null;
  actorName?: string | null;
  reason?: string | null;
  changeType?: string;
  /** Force a new leg cycle (assign/reassign): close the old active leg first. */
  newCycle?: boolean;
  /** Handover: keep the old leg as-is (still DEPARTED) until Hand Over completes. */
  keepOldLeg?: boolean;
  /** Swap: the old departed leg stays open as RETURNING until Back at Office. */
  oldLegMode?: 'RELEASED' | 'RETURNING';
};

function isLegModelEnvSet(): boolean | null {
  const v = process.env.CAR_LEG_MODEL;
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
}

export async function legModelEnabled(db: any): Promise<boolean> {
  const env = isLegModelEnvSet();
  if (env !== null) return env;
  try {
    const row = await db.systemSetting.findUnique({
      where: { key: LEG_FLAG_KEY },
      select: { value: true },
    });
    return row?.value === '1' || row?.value === 'true';
  } catch {
    return false;
  }
}

/** Same status mapping as the Phase 1B backfill SQL (terminal precedence first). */
export function mapLegStatus(a: any, trip: any): LegStatus {
  if (trip?.status === 'COMPLETED') return 'COMPLETED';
  if (trip?.status === 'CANCELLED') return 'CANCELLED';
  if (trip?.status === 'WAITING_HANDOVER') return 'WAITING_HANDOVER';
  if (trip?.status === 'WAITING_REPLACEMENT' || a?.issueReportedAt != null) return 'WAITING_REPLACEMENT';
  if (a?.releasedAt != null) return 'RELEASED';
  if (a?.driverBackAtOfficeAt != null) return 'BACK_AT_OFFICE';
  // Phase 3A: Depart is its own tap. Rows read from the DB always carry
  // departedAt (null or a date); legacy/bare fixture objects omit the key and
  // keep the Phase 1 start-reading fallback.
  if (a?.departedAt != null) return 'DEPARTED';
  if (a?.departedAt === undefined && (trip?.status === 'STARTED' || a?.startOdoAt != null || a?.startOdoKm != null)) return 'DEPARTED';
  if (a?.pendingOdoStage === 'READY' || a?.driverArrivedAt != null) return 'READY';
  if (a?.startOdoKm != null || a?.startOdoAt != null) return 'READY';
  if (a?.driverNotedAt != null) return 'NOTED';
  return 'ASSIGNED';
}

export function isActiveLegStatus(status: string | null | undefined): boolean {
  return !!status && ACTIVE_LEG_STATUSES.includes(status as LegStatus);
}

export type LegOdoStatus = 'ACTIVE' | 'SUPERSEDED' | 'RELEASED';

/**
 * Phase 7 (Q4/Q8/Q14): decide the odometer status of a leg from its lifecycle
 * status and its own readings. A leg that actually ran (departed or has an end
 * reading) keeps an ACTIVE odometer even when later released/cancelled, so its
 * distance still counts. A leg released/cancelled before it ran does not count:
 * SUPERSEDED when it already held a start reading (old car before a change),
 * RELEASED otherwise.
 */
export function deriveLegOdoStatus(leg: any, status: string): LegOdoStatus {
  if (status !== 'RELEASED' && status !== 'CANCELLED') return 'ACTIVE';
  const ran = leg?.departedAt != null || leg?.driverBackAtOfficeAt != null || leg?.endOdoKm != null;
  if (ran) return 'ACTIVE';
  return leg?.startOdoKm != null ? 'SUPERSEDED' : 'RELEASED';
}

function legWhere(ref: { requestId?: string; assignmentId?: string } | string) {
  if (typeof ref === 'string') {
    // Accept either an assignment id or a request id only when unambiguous is
    // impossible — callers should pass an object; a bare string is treated as
    // assignmentId (the most common call site).
    return { assignmentId: ref };
  }
  if (ref.assignmentId) return { id: ref.assignmentId };
  if (ref.requestId) return { requestId: ref.requestId };
  return null;
}

export type ActiveLegView = {
  source: 'leg' | 'assignment';
  assignmentId: string;
  requestId: string;
  legId: string | null;
  status: LegStatus;
  vehicleId: string | null;
  driverId: string | null;
  startOdoKm: number | null;
  endOdoKm: number | null;
  leg: any | null;
  assignment: any;
};

/**
 * Central compat read resolver. When the flag is on and `activeLegId` is linked,
 * reads come from the leg; otherwise they fall back to the assignment/trip
 * projection (old code keeps writing it during the compatibility window).
 */
export async function resolveActiveLeg(
  db: any,
  ref: { requestId?: string; assignmentId?: string } | string,
): Promise<ActiveLegView | null> {
  const where = legWhere(ref);
  if (!where) return null;
  const assignment = await db.carAssignment.findUnique({
    where,
    include: { trip: true, activeLeg: true },
  });
  if (!assignment) return null;
  const enabled = await legModelEnabled(db);
  if (enabled && assignment.activeLeg) {
    const leg = assignment.activeLeg;
    return {
      source: 'leg',
      assignmentId: assignment.id,
      requestId: assignment.requestId,
      legId: leg.id,
      status: leg.status as LegStatus,
      vehicleId: leg.vehicleId ?? null,
      driverId: leg.driverId ?? null,
      startOdoKm: leg.startOdoKm ?? null,
      endOdoKm: leg.endOdoKm ?? null,
      leg,
      assignment,
    };
  }
  return {
    source: 'assignment',
    assignmentId: assignment.id,
    requestId: assignment.requestId,
    legId: enabled ? (assignment.activeLegId ?? null) : null,
    status: mapLegStatus(assignment, assignment.trip),
    vehicleId: assignment.vehicleId ?? null,
    driverId: assignment.driverId ?? null,
    startOdoKm: assignment.startOdoKm ?? null,
    endOdoKm: assignment.endOdoKm ?? null,
    leg: null,
    assignment,
  };
}

export async function resolveLegId(
  db: any,
  ref: { requestId?: string; assignmentId?: string } | string,
): Promise<string | null> {
  const view = await resolveActiveLeg(db, ref);
  return view?.legId ?? null;
}


const legReadDepth = new AsyncLocalStorage<boolean>();

/** Run a callback with the leg read overlay disabled (sync reads the source row). */
export function withoutLegReadOverlay<T>(fn: () => Promise<T>): Promise<T> {
  return legReadDepth.run(true, fn);
}
const legReadInstalled = new WeakSet<object>();
const legFlagCache = new WeakMap<object, { at: number; value: boolean }>();

function collectLegIds(value: any, out = new Set<string>(), seen = new WeakSet<object>()): Set<string> {
  if (!value || typeof value !== 'object' || value instanceof Date || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectLegIds(item, out, seen);
    return out;
  }
  const o = value as Record<string, any>;
  if (typeof o.activeLegId === 'string' && o.activeLegId) out.add(o.activeLegId);
  if (typeof o.legId === 'string' && o.legId && typeof o.assignmentId === 'string') out.add(o.legId);
  if (o.trip && typeof o.trip === 'object' && typeof o.trip.legId === 'string' && o.trip.legId) out.add(o.trip.legId);
  for (const key of Object.keys(o)) {
    const v = o[key];
    if (v && typeof v === 'object') collectLegIds(v, out, seen);
  }
  return out;
}

function applyLegOverlay<T>(value: T, legs: Map<string, any>, seen: WeakSet<object>): T {
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const arr = value as any[];
    for (let i = 0; i < arr.length; i++) arr[i] = applyLegOverlay(arr[i], legs, seen);
    return value;
  }
  const o = value as Record<string, any>;
  const leg = typeof o.activeLegId === 'string' ? legs.get(o.activeLegId) : null;
  if (leg) {
    // Prefer the linked leg for every copied scalar the query returned.
    for (const key of LEG_COPY_FIELDS) {
      if (key === 'requestId') continue;
      if (Object.prototype.hasOwnProperty.call(o, key)) {
        const lv = leg[key] ?? null;
        (o as any)[key] = lv;
      }
    }
    // Keep an included trip mirror in step with the leg's id + odometer.
    if (o.trip && typeof o.trip === 'object' && !Array.isArray(o.trip)) {
      const t = o.trip as Record<string, any>;
      if (Object.prototype.hasOwnProperty.call(t, 'legId')) t.legId = leg.id;
      if (Object.prototype.hasOwnProperty.call(t, 'startMileage') && leg.startOdoKm != null) t.startMileage = leg.startOdoKm;
      if (Object.prototype.hasOwnProperty.call(t, 'endMileage') && leg.endOdoKm != null) t.endMileage = leg.endOdoKm;
    }
  } else if (typeof o.legId === 'string' && typeof o.assignmentId === 'string' && legs.has(o.legId)) {
    // Direct car_trips read: mileage is authoritative on the linked leg (Q14).
    const tl = legs.get(o.legId);
    if (Object.prototype.hasOwnProperty.call(o, 'startMileage') && tl.startOdoKm != null) o.startMileage = tl.startOdoKm;
    if (Object.prototype.hasOwnProperty.call(o, 'endMileage') && tl.endOdoKm != null) o.endMileage = tl.endOdoKm;
  }
  for (const key of Object.keys(o)) {
    const v = o[key];
    if (v && typeof v === 'object') applyLegOverlay(v, legs, seen);
  }
  return value;
}

/**
 * Overlay linked leg values onto assignment/trip-shaped read results (direct
 * rows and nested includes). When the flag is on and `activeLegId` is linked,
 * copied fields and trip mileage prefer the leg; when the flag is off or no
 * leg is linked, the result is unchanged (projection fallback).
 */
export async function overlayLegReadResult<T>(db: any, result: T, ids?: Set<string>): Promise<T> {
  if (!result || typeof result !== 'object') return result;
  const legIds = ids ?? collectLegIds(result);
  if (legIds.size === 0) return result;
  let legs: any[] = [];
  try {
    legs = await legReadDepth.run(true, () =>
      db.carTripLeg.findMany({ where: { id: { in: [...legIds] } } }));
  } catch {
    return result;
  }
  if (!legs || !legs.length) return result;
  const map = new Map<string, any>(legs.map((l: any) => [l.id, l]));
  return applyLegOverlay(result, map, new WeakSet<object>());
}

/** Only delegate actions that return rows can contain a linked assignment/trip. */
const LEG_READ_ACTIONS = new Set([
  'findMany', 'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow',
]);

async function legFlagEnabled(db: any, cacheMs: number): Promise<boolean> {
  const env = isLegModelEnvSet();
  if (env !== null) return env;
  if (cacheMs > 0) {
    const hit = legFlagCache.get(db);
    if (hit && Date.now() - hit.at < cacheMs) return hit.value;
  }
  const value = await legReadDepth.run(true, () => legModelEnabled(db));
  if (cacheMs > 0) legFlagCache.set(db, { at: Date.now(), value });
  return value;
}

/**
 * Central read adoption for the compatibility window: install on the Prisma
 * client so every assignment/trip Prisma read prefers the linked leg when
 * `car.leg_model` is on. Writes are not touched; the sync helpers stay in
 * charge of dual-write and logs.
 */
export function installLegReadMiddleware(db: any, opts: { cacheMs?: number } = {}): void {
  if (!db || typeof db.$use !== 'function' || legReadInstalled.has(db)) return;
  legReadInstalled.add(db);
  const cacheMs = opts.cacheMs ?? 0;
  db.$use(async (params: any, next: any) => {
    if (legReadDepth.getStore()) return next(params);
    if (!LEG_READ_ACTIONS.has(params.action)) return next(params);
    let injected = false;
    if (params.model === 'CarAssignment' && params.args?.select && typeof params.args.select === 'object'
      && !Object.prototype.hasOwnProperty.call(params.args.select, 'activeLegId')) {
      params.args.select = { ...params.args.select, activeLegId: true };
      injected = true;
    }
    const result = await next(params);
    if (!result || typeof result !== 'object') return result;
    const ids = collectLegIds(result);
    if (ids.size === 0) return result;
    try {
      if (!(await legFlagEnabled(db, cacheMs))) return result;
      const overlaid = await overlayLegReadResult(db, result, ids);
      if (injected) {
        const rows = Array.isArray(overlaid) ? overlaid : [overlaid];
        for (const row of rows as any[]) {
          if (row && typeof row === 'object') delete row.activeLegId;
        }
      }
      return overlaid;
    } catch {
      return result;
    }
  });
}

function sameValue(a: any, b: any): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a == null && b == null) return true;
  if (a instanceof Date || b instanceof Date) {
    if (a == null || b == null) return false;
    return new Date(a).getTime() === new Date(b).getTime();
  }
  return a === b;
}

function snapshotOf(row: any) {
  return {
    status: row.status,
    vehicleId: row.vehicleId,
    driverId: row.driverId ?? null,
    tripInstruction: row.tripInstruction ?? null,
    startOdoKm: row.startOdoKm ?? null,
    endOdoKm: row.endOdoKm ?? null,
  };
}

function copyDataFromAssignment(a: any): Record<string, any> {
  const data: Record<string, any> = {};
  for (const key of LEG_COPY_FIELDS) {
    if (key === 'requestId') continue; // set explicitly from the assignment row
    data[key] = a[key] ?? null;
  }
  return data;
}

async function syncLegTx(tx: any, assignmentId: string, opts: LegSyncOpts): Promise<any> {
  // Serialize concurrent syncs for the same assignment inside the transaction.
  await tx.$queryRawUnsafe(
    `SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))`,
    `car-trip-leg:${assignmentId}`,
  );

  const a = await tx.carAssignment.findUnique({
    where: { id: assignmentId },
    include: { trip: true, activeLeg: true },
  });
  if (!a) return { skipped: true, reason: 'no_assignment' };

  const status = mapLegStatus(a, a.trip);
  const copy = copyDataFromAssignment(a);
  const oldLeg = a.activeLeg ?? null;

  let leg: any;
  let action: 'created' | 'replaced' | 'updated';
  let changedFields: string[] = [];
  let beforeSnap: any = null;
  let oldLegId: string | null = null;

  const newCycle = opts.newCycle === true;
  const closeOldLeg = !opts.keepOldLeg;

  if (oldLeg && !newCycle) {
    // Update the current leg in place (any normal status/field transition).
    for (const key of Object.keys(copy)) {
      if (!sameValue(oldLeg[key], copy[key])) changedFields.push(key);
    }
    if (oldLeg.status !== status) changedFields.push('status');
    beforeSnap = snapshotOf(oldLeg);
    leg = await tx.carTripLeg.update({
      where: { id: oldLeg.id },
      data: { ...copy, status, odoStatus: deriveLegOdoStatus({ ...oldLeg, ...copy }, status) },
    });
    action = 'updated';
  } else {
    // New leg cycle: close the old active leg first (non-deferrable partial
    // unique index on one ACTIVE leg per request), then insert the new leg.
    if (oldLeg) {
      oldLegId = oldLeg.id;
      if (opts.oldLegMode === 'RETURNING') {
        if (isActiveLegStatus(oldLeg.status)) {
          await tx.carTripLeg.update({
            where: { id: oldLeg.id },
            data: {
              status: 'RETURNING',
              odoStatus: deriveLegOdoStatus(oldLeg, 'RETURNING'),
            },
          });
        }
      } else if (closeOldLeg && isActiveLegStatus(oldLeg.status)) {
        await tx.carTripLeg.update({
          where: { id: oldLeg.id },
          data: {
            status: 'RELEASED',
            releasedAt: oldLeg.releasedAt ?? new Date(),
            odoStatus: deriveLegOdoStatus(oldLeg, 'RELEASED'),
          },
        });
      }
      beforeSnap = snapshotOf(oldLeg);
    }
    const last = await tx.carTripLeg.findFirst({
      where: { assignmentId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    const seq = (last?.seq ?? 0) + 1;
    leg = await tx.carTripLeg.create({
      data: {
        ...copy,
        requestId: a.requestId,
        assignmentId,
        seq,
        status,
        odoStatus: deriveLegOdoStatus(copy, status),
        ...(opts.oldLegMode === 'RETURNING' && oldLegId ? { changeFromLegId: oldLegId } : {}),
      },
    });
    await tx.carAssignment.update({
      where: { id: a.id },
      data: { activeLegId: leg.id },
    });
    action = oldLeg ? 'replaced' : 'created';
    changedFields = ['created'];
  }

  // Keep pointers/mirror/expenses aligned with the active leg.
  if (a.trip) {
    const mirror: Record<string, any> = { legId: leg.id };
    if (leg.startOdoKm != null) mirror.startMileage = leg.startOdoKm;
    if (leg.endOdoKm != null) mirror.endMileage = leg.endOdoKm;
    await tx.carTrip.update({ where: { id: a.trip.id }, data: mirror });
    await tx.carExpense.updateMany({
      where: { tripId: a.trip.id },
      data: { legId: leg.id },
    });
  }

  // Log lifecycle changes only: creation, replacement, or a status change.
  // Field-only updates (ETA, instruction, late odometer) already have their
  // own audit logs and must not add noise here.
  const statusChanged = action !== 'updated' || (beforeSnap && beforeSnap.status !== status);
  let logId: string | null = null;
  if (statusChanged) {
    const afterSnap = snapshotOf(leg);
    const log = await tx.tripChangeLog.create({
      data: {
        requestId: a.requestId,
        assignmentId: a.id,
        legId: leg.id,
        oldLegId,
        newLegId: action === 'updated' ? null : leg.id,
        changeType: action === 'created'
          ? 'LEG_CREATED'
          : action === 'replaced'
            ? (opts.oldLegMode === 'RETURNING' && opts.changeType ? opts.changeType : 'LEG_REPLACED')
            : (opts.changeType ?? 'LEG_STATUS_CHANGED'),
        actorId: opts.actorId ?? null,
        actorName: opts.actorName ?? null,
        reason: opts.reason ?? null,
        ...(beforeSnap ? { before: beforeSnap as any } : {}),
        after: afterSnap as any,
      },
    });
    logId = log.id;
  }

  return {
    skipped: false,
    action,
    legId: leg.id,
    seq: leg.seq,
    status,
    changedFields,
    oldLegId,
    logId,
  };
}

export async function syncLegForAssignment(
  db: any,
  assignmentId: string,
  opts: LegSyncOpts = {},
): Promise<any> {
  // Read the assignment projection itself, never the overlay: the sync source
  // of truth is the row the write path just updated.
  return legReadDepth.run(true, async () => {
    if (!(await legModelEnabled(db))) {
      return { skipped: true, reason: 'flag_off' };
    }
    if (typeof db.$transaction === 'function') {
      return db.$transaction((tx: any) => syncLegTx(tx, assignmentId, opts), { timeout: 30000 });
    }
    return syncLegTx(db, assignmentId, opts);
  });
}
