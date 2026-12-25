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
  | 'ASSIGNED' | 'NOTED' | 'READY' | 'DEPARTED' | 'BACK_AT_OFFICE'
  | 'COMPLETED' | 'RELEASED' | 'CANCELLED';

export const LEG_FLAG_KEY = 'car.leg_model';
export const ACTIVE_LEG_STATUSES: LegStatus[] = ['ASSIGNED', 'NOTED', 'READY', 'DEPARTED', 'BACK_AT_OFFICE'];
export const TERMINAL_LEG_STATUSES: LegStatus[] = ['COMPLETED', 'RELEASED', 'CANCELLED'];

export const LEG_COPY_FIELDS = [
  'requestId', 'carRequestId', 'vehicleId', 'driverId', 'assignedById', 'assignedAt',
  'tripInstruction', 'releasedAt', 'driverNotedAt', 'driverArrivedAt', 'driverBackAtOfficeAt',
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
  if (a?.releasedAt != null) return 'RELEASED';
  if (a?.driverBackAtOfficeAt != null) return 'BACK_AT_OFFICE';
  if (trip?.status === 'STARTED' || a?.startOdoAt != null || a?.startOdoKm != null) return 'DEPARTED';
  if (a?.pendingOdoStage === 'READY' || a?.driverArrivedAt != null) return 'READY';
  if (a?.driverNotedAt != null) return 'NOTED';
  return 'ASSIGNED';
}

export function isActiveLegStatus(status: string | null | undefined): boolean {
  return !!status && ACTIVE_LEG_STATUSES.includes(status as LegStatus);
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
  const changeType = opts.changeType ?? 'LEG_SYNC';

  let leg: any;
  let action: 'created' | 'replaced' | 'updated';
  let changedFields: string[] = [];
  let beforeSnap: any = null;
  let oldLegId: string | null = null;

  const oldActive = oldLeg ? isActiveLegStatus(oldLeg.status) : false;
  const mappedActive = isActiveLegStatus(status);
  const newCycle = opts.newCycle === true || (oldActive && mappedActive && !!legCycleReset(a, oldLeg));

  if (oldLeg && !newCycle) {
    // Update the current leg in place (any normal status/field transition).
    for (const key of Object.keys(copy)) {
      if (!sameValue(oldLeg[key], copy[key])) changedFields.push(key);
    }
    if (oldLeg.status !== status) changedFields.push('status');
    beforeSnap = snapshotOf(oldLeg);
    leg = await tx.carTripLeg.update({
      where: { id: oldLeg.id },
      data: { ...copy, status },
    });
    action = 'updated';
  } else {
    // New leg cycle: close the old active leg first (non-deferrable partial
    // unique index on one ACTIVE leg per request), then insert the new leg.
    if (oldLeg) {
      oldLegId = oldLeg.id;
      if (isActiveLegStatus(oldLeg.status)) {
        await tx.carTripLeg.update({
          where: { id: oldLeg.id },
          data: { status: 'RELEASED', releasedAt: oldLeg.releasedAt ?? new Date() },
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
  } else {
    // Link pointer stays current even when no trip row exists yet.
    if (!oldLeg || action !== 'updated') {
      await tx.carAssignment.update({ where: { id: a.id }, data: { activeLegId: leg.id } });
    }
  }

  const statusChanged = action !== 'updated'
    || (beforeSnap && beforeSnap.status !== status)
    || changedFields.includes('status');
  const odoChanged = changedFields.includes('startOdoKm') || changedFields.includes('endOdoKm');
  const vehicleChanged = changedFields.includes('vehicleId') || changedFields.includes('driverId');
  const shouldLog = action !== 'updated' || statusChanged || odoChanged || vehicleChanged;
  let logId: string | null = null;
  if (shouldLog) {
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
            ? 'LEG_REPLACED'
            : changeType,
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

/** True when a fresh assignment cycle (cleared timestamps/odometer) reuses a row. */
function legCycleReset(a: any, leg: any): boolean {
  // A reused assignment row has been reset by assign()/reassign() so its cycle
  // fields are null/new while the linked leg is still active from the old cycle.
  if (a.assignedAt && leg.assignedAt) {
    const aAt = new Date(a.assignedAt).getTime();
    const lAt = new Date(leg.assignedAt).getTime();
    if (aAt !== lAt) return true;
  }
  if (a.startOdoKm == null && leg.startOdoKm != null) return true;
  return false;
}

export async function syncLegForAssignment(
  db: any,
  assignmentId: string,
  opts: LegSyncOpts = {},
): Promise<any> {
  if (!(await legModelEnabled(db))) {
    return { skipped: true, reason: 'flag_off' };
  }
  if (typeof db.$transaction === 'function') {
    return db.$transaction((tx: any) => syncLegTx(tx, assignmentId, opts), { timeout: 30000 });
  }
  return syncLegTx(db, assignmentId, opts);
}
