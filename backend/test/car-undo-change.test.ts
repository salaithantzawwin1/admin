/**
 * Plan shared-trip seat capacity + undo change (§3): admin-only undo of the
 * latest driver/vehicle change (REASSIGN, DRIVER_TAKEOVER, DRIVER_HANDOVER,
 * VEHICLE_DRIVER_CHANGE) with a mandatory reason, audit, and no history delete.
 *
 * Mock Prisma + real CarsService, controller metadata, and CarPanel pins.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-undo-change.test.ts
 */
process.env.CAR_LEG_MODEL = '1';
require('reflect-metadata');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { CarsService } = require('../src/cars/cars.service');
const { CarsController } = require('../src/cars/cars.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');

const REQ = 'r1';
const ASG = 'a1';
const ACTOR = { userId: 'u-admin', username: 'admin1' };
const T0 = new Date('2026-12-31T02:00:00.000Z');
const DEPARTED_AT = new Date('2026-12-31T02:30:00.000Z');
const CHANGED_AT = new Date('2026-12-31T03:00:00.000Z');
const AUDIT_AT = new Date('2026-12-31T03:00:01.000Z');
const OLD_ETA = new Date('2026-12-31T06:00:00.000Z');
const CURRENT_ETA = new Date('2026-12-31T07:00:00.000Z');
const CURRENT_DELAY_UNTIL = new Date('2026-12-31T07:30:00.000Z');

type Mode = 'REASSIGN' | 'DRIVER_TAKEOVER' | 'DRIVER_HANDOVER' | 'VEHICLE_DRIVER_CHANGE';
type World = ReturnType<typeof buildWorld>;

function buildWorld(mode: Mode = 'REASSIGN', over: any = {}) {
  const oldLeg: any = {
    id: 'leg1',
    requestId: REQ,
    carRequestId: 'cr1',
    assignmentId: ASG,
    seq: 1,
    status: mode === 'REASSIGN' || mode === 'DRIVER_TAKEOVER' ? 'RELEASED' : mode === 'DRIVER_HANDOVER' ? 'DEPARTED' : 'RETURNING',
    odoStatus: mode === 'REASSIGN' ? 'RELEASED' : mode === 'DRIVER_TAKEOVER' ? 'SUPERSEDED' : 'ACTIVE',
    vehicleId: 'v1',
    driverId: 'd1',
    assignedById: 'u-admin',
    assignedAt: T0,
    tripInstruction: 'old instruction',
    releasedAt: mode === 'REASSIGN' || mode === 'DRIVER_TAKEOVER' ? CHANGED_AT : null,
    driverNotedAt: T0,
    driverArrivedAt: mode === 'REASSIGN' ? null : T0,
    departedAt: mode === 'DRIVER_HANDOVER' || mode === 'VEHICLE_DRIVER_CHANGE' ? DEPARTED_AT : null,
    driverBackAtOfficeAt: null,
    issueReportedAt: null,
    issueReason: null,
    issueLocation: null,
    estimatedReturnAt: OLD_ETA,
    requesterDelayUntil: new Date('2026-12-31T05:30:00.000Z'),
    requesterDelayMinutes: 5,
    requesterDelayAskedAt: T0,
    requesterArrivedAt: null,
    requesterReadyAt: null,
    requesterEtaCardSentAt: null,
    requesterCardMessageId: 'old-req-card',
    startOdoKm: mode === 'REASSIGN' ? null : 1000,
    startOdoPhoto: mode === 'REASSIGN' ? null : 'start.jpg',
    startOdoAt: mode === 'REASSIGN' ? null : T0,
    endOdoKm: null,
    endOdoPhoto: null,
    endOdoAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    odoReadKm: null,
    odoReadAt: null,
    odoReadSource: null,
    odoReadConfidence: null,
    odoCheckedAt: null,
    telegramMessageId: 'old-msg-100',
    odoNudgeAt: null,
    replacedFromLegId: null,
    changeFromLegId: null,
    handoverFromLegId: null,
    handoverOdoKm: null,
    handoverOdoPhoto: null,
    handoverOdoAt: null,
    takeoverAt: null,
    handoverConfirmedAt: null,
    ...(over.oldLeg || {}),
  };

  const newLeg: any = {
    id: 'leg2',
    requestId: REQ,
    carRequestId: 'cr1',
    assignmentId: ASG,
    seq: 2,
    status: mode === 'REASSIGN' || mode === 'VEHICLE_DRIVER_CHANGE' ? 'ASSIGNED' : mode === 'DRIVER_TAKEOVER' ? 'READY' : 'WAITING_HANDOVER',
    odoStatus: 'ACTIVE',
    vehicleId: mode === 'REASSIGN' || mode === 'VEHICLE_DRIVER_CHANGE' ? 'v2' : 'v1',
    driverId: 'd2',
    assignedById: 'u-admin',
    assignedAt: CHANGED_AT,
    tripInstruction: 'new instruction',
    releasedAt: null,
    driverNotedAt: mode === 'DRIVER_TAKEOVER' ? T0 : null,
    driverArrivedAt: mode === 'DRIVER_TAKEOVER' ? T0 : null,
    departedAt: mode === 'DRIVER_HANDOVER' ? DEPARTED_AT : null,
    driverBackAtOfficeAt: null,
    issueReportedAt: null,
    issueReason: null,
    issueLocation: null,
    estimatedReturnAt: CURRENT_ETA,
    requesterDelayUntil: CURRENT_DELAY_UNTIL,
    requesterDelayMinutes: 15,
    requesterDelayAskedAt: CHANGED_AT,
    requesterArrivedAt: null,
    requesterReadyAt: null,
    requesterEtaCardSentAt: null,
    requesterCardMessageId: 'new-req-card',
    startOdoKm: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? 1000 : null,
    startOdoPhoto: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? 'start.jpg' : null,
    startOdoAt: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? T0 : null,
    endOdoKm: null,
    endOdoPhoto: null,
    endOdoAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    odoReadKm: null,
    odoReadAt: null,
    odoReadSource: null,
    odoReadConfidence: null,
    odoCheckedAt: null,
    telegramMessageId: 'new-msg-200',
    odoNudgeAt: null,
    replacedFromLegId: null,
    changeFromLegId: mode === 'VEHICLE_DRIVER_CHANGE' ? 'leg1' : null,
    handoverFromLegId: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? 'leg1' : null,
    handoverOdoKm: null,
    handoverOdoPhoto: null,
    handoverOdoAt: null,
    takeoverAt: null,
    handoverConfirmedAt: null,
    ...(over.newLeg || {}),
  };

  const trip: any = {
    id: 't1',
    assignmentId: ASG,
    legId: 'leg2',
    status: mode === 'DRIVER_HANDOVER' ? 'WAITING_HANDOVER' : 'NOT_STARTED',
    startMileage: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? 1000 : null,
    endMileage: null,
    startedAt: mode === 'DRIVER_TAKEOVER' || mode === 'DRIVER_HANDOVER' ? T0 : null,
    completedAt: null,
    remarks: null,
    ...(over.trip || {}),
  };

  const assignment: any = {
    id: ASG,
    requestId: REQ,
    carRequestId: 'cr1',
    activeLegId: 'leg2',
    vehicleId: newLeg.vehicleId,
    driverId: 'd2',
    assignedById: 'u-admin',
    assignedAt: CHANGED_AT,
    tripInstruction: 'new instruction',
    releasedAt: null,
    driverNotedAt: newLeg.driverNotedAt,
    driverArrivedAt: newLeg.driverArrivedAt,
    departedAt: newLeg.departedAt,
    driverBackAtOfficeAt: null,
    issueReportedAt: null,
    issueReason: null,
    issueLocation: null,
    startOdoKm: newLeg.startOdoKm,
    startOdoPhoto: newLeg.startOdoPhoto,
    startOdoAt: newLeg.startOdoAt,
    endOdoKm: null,
    endOdoPhoto: null,
    endOdoAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    odoReadKm: null,
    odoReadAt: null,
    odoReadSource: null,
    odoReadConfidence: null,
    odoCheckedAt: null,
    telegramMessageId: 'new-msg-200',
    odoNudgeAt: null,
    estimatedReturnAt: CURRENT_ETA,
    requesterDelayUntil: CURRENT_DELAY_UNTIL,
    requesterDelayMinutes: 15,
    requesterDelayAskedAt: CHANGED_AT,
    requesterArrivedAt: null,
    requesterReadyAt: null,
    requesterEtaCardSentAt: null,
    requesterCardMessageId: 'new-req-card',
    ...(over.assignment || {}),
  };

  const carReq: any = {
    id: 'cr1',
    requestId: REQ,
    vehicleId: assignment.vehicleId,
    driverId: assignment.driverId,
    sharedTripId: over.sharedTripId ?? null,
    startDate: new Date(Date.now() - 60 * 60 * 1000),
    endDate: new Date(Date.now() + 4 * 60 * 60 * 1000),
    ...(over.carReq || {}),
  };

  const vehicles: any = {
    v1: {
      id: 'v1',
      vehicleNo: 'V1',
      brandModel: 'Old Truck',
      status: mode === 'REASSIGN' ? 'AVAILABLE' : 'IN_USE',
    },
    v2: { id: 'v2', vehicleNo: 'V2', brandModel: 'New Truck', status: 'IN_USE' },
  };
  for (const [id, patch] of Object.entries(over.vehicles || {})) {
    vehicles[id] = { ...vehicles[id], ...(patch as any) };
  }
  const drivers: any = {
    d1: {
      id: 'd1',
      name: 'Old Driver',
      status: mode === 'REASSIGN' || mode === 'DRIVER_TAKEOVER' ? 'AVAILABLE' : 'ON_TRIP',
    },
    d2: { id: 'd2', name: 'New Driver', status: 'ON_TRIP' },
  };
  for (const [id, patch] of Object.entries(over.drivers || {})) {
    drivers[id] = { ...drivers[id], ...(patch as any) };
  }

  const beforeStatus = mode === 'REASSIGN' ? 'NOTED' : mode === 'DRIVER_TAKEOVER' ? 'READY' : 'DEPARTED';
  let latestLog: any = {
    id: 'log1',
    requestId: REQ,
    assignmentId: ASG,
    legId: 'leg2',
    oldLegId: 'leg1',
    newLegId: 'leg2',
    changeType: mode === 'VEHICLE_DRIVER_CHANGE' ? 'VEHICLE_DRIVER_CHANGE' : 'LEG_REPLACED',
    actorId: 'u-admin',
    actorName: 'admin1',
    reason: 'Original change',
    before: {
      status: beforeStatus,
      vehicleId: 'v1',
      driverId: 'd1',
      tripInstruction: 'old instruction',
    },
    after: {
      status: newLeg.status,
      vehicleId: newLeg.vehicleId,
      driverId: 'd2',
      tripInstruction: 'new instruction',
    },
    createdAt: CHANGED_AT,
  };
  if (over.latestLog === null) latestLog = null;
  else if (over.latestLog) latestLog = { ...latestLog, ...over.latestLog };

  let reassignAudit: any = {
    id: 'audit-reassign',
    action: 'CAR_REASSIGNED',
    createdAt: over.auditAt ?? AUDIT_AT,
    username: 'admin1',
    oldValue: { vehicleId: 'v1', driverId: 'd1' },
    newValue: {
      vehicleId: newLeg.vehicleId,
      driverId: 'd2',
      reason: 'Original change',
      ...(mode === 'DRIVER_TAKEOVER' ? { handover: 'TAKEOVER' } : {}),
      ...(mode === 'DRIVER_HANDOVER' ? { handover: 'WAITING_HANDOVER' } : {}),
      ...(mode === 'VEHICLE_DRIVER_CHANGE' ? { handover: 'SWAP', swap: true } : {}),
    },
  };
  if (over.reassignAudit === null) reassignAudit = null;
  else if (over.reassignAudit) {
    reassignAudit = {
      ...reassignAudit,
      ...over.reassignAudit,
      newValue: { ...reassignAudit.newValue, ...(over.reassignAudit.newValue || {}) },
    };
  }
  if (over.auditNewValue) {
    reassignAudit = reassignAudit
      ? { ...reassignAudit, newValue: { ...reassignAudit.newValue, ...over.auditNewValue } }
      : null;
  }

  const legs: any = { leg1: oldLeg, leg2: newLeg };
  if (over.extraLegs) Object.assign(legs, over.extraLegs);
  const logs: any[] = latestLog ? [latestLog] : [];
  const writes: any[] = [];
  const audits: any[] = [];
  const events: any[] = [];
  const tgCalls: any[] = [];
  const returnLegs: any[] = over.otherReturningLeg ? [over.otherReturningLeg] : [];
  const requestStatus: string = over.requestStatus ?? 'IN_PROGRESS';

  const state: any = {
    requestStatus,
    requestDoc: null,
    assignment,
    trip,
    carReq,
    legs,
    vehicles,
    drivers,
    logs,
    latestLog,
    reassignAudit,
    writes,
    audits,
    events,
    tgCalls,
    legsState: legs,
    transactionStarted: false,
  };

  const prisma: any = {
    requestDocument: {
      findUnique: async (args: any) => {
        if (args?.where?.id !== REQ) return null;
        return {
          id: REQ,
          docNumber: 'CAR-202612-0300',
          status: state.requestStatus,
          requesterId: 'u-req',
          carRequest: {
            id: 'cr1',
            requestId: REQ,
            vehicleId: state.carReq.vehicleId,
            driverId: state.carReq.driverId,
            sharedTripId: state.carReq.sharedTripId,
            startDate: state.carReq.startDate,
            endDate: state.carReq.endDate,
            assignment: { ...state.assignment, trip: state.trip },
          },
        };
      },
      update: async (args: any) => {
        state.writes.push({ table: 'requestDocument', args });
        return {};
      },
    },
    carRequest: {
      update: async (args: any) => {
        state.writes.push({ table: 'carRequest', args });
        Object.assign(state.carReq, args.data);
        return state.carReq;
      },
      count: async (args: any) => {
        const w = args?.where || {};
        if (w.vehicleId && over.otherRequestsByVehicle?.[w.vehicleId]) return 1;
        if (w.driverId && over.otherRequestsByDriver?.[w.driverId]) return 1;
        return 0;
      },
    },
    carAssignment: {
      update: async (args: any) => {
        state.writes.push({ table: 'carAssignment', args });
        Object.assign(state.assignment, args.data);
        return state.assignment;
      },
      count: async (args: any) => {
        const w = args?.where || {};
        if (w.vehicleId && over.otherAssignmentsByVehicle?.[w.vehicleId]) return 1;
        if (w.driverId && over.otherAssignmentsByDriver?.[w.driverId]) return 1;
        return 0;
      },
      findMany: async () => [],
    },
    carTripLeg: {
      findUnique: async (args: any) => (state.legs[args?.where?.id] ? { ...state.legs[args.where.id] } : null),
      findFirst: async (args: any) => {
        const w = args?.where || {};
        if (w.status === 'RETURNING') {
          return returnLegs.find((l: any) =>
            (w.vehicleId && l.vehicleId === w.vehicleId) || (w.driverId && l.driverId === w.driverId)) ?? null;
        }
        return null;
      },
      update: async (args: any) => {
        state.writes.push({ table: 'carTripLeg', args });
        const leg = state.legs[args.where.id];
        if (!leg) throw new Error(`leg not found: ${args.where.id}`);
        const nextStatus = args.data.status ?? leg.status;
        const active = ['ASSIGNED', 'NOTED', 'READY', 'DEPARTED', 'BACK_AT_OFFICE'];
        if (active.includes(nextStatus)) {
          const conflict = Object.values(state.legs).find((l: any) =>
            l.id !== leg.id && l.requestId === leg.requestId && active.includes(l.status));
          if (conflict) throw new Error('Unique constraint failed on the fields: (`requestId`)');
        }
        Object.assign(leg, args.data);
        return { ...leg };
      },
    },
    carTrip: {
      update: async (args: any) => {
        state.writes.push({ table: 'carTrip', args });
        Object.assign(state.trip, args.data);
        return state.trip;
      },
    },
    vehicle: {
      findUnique: async (args: any) => state.vehicles[args?.where?.id] ?? null,
      update: async (args: any) => {
        state.writes.push({ table: 'vehicle', args });
        const v = state.vehicles[args.where.id];
        if (v) Object.assign(v, args.data);
        return v ?? {};
      },
    },
    driver: {
      findUnique: async (args: any) => state.drivers[args?.where?.id] ?? null,
      update: async (args: any) => {
        state.writes.push({ table: 'driver', args });
        const d = state.drivers[args.where.id];
        if (d) Object.assign(d, args.data);
        return d ?? {};
      },
    },
    tripChangeLog: {
      findFirst: async (args: any) => {
        if (args?.where?.assignmentId === ASG) return state.logs.length ? state.logs[state.logs.length - 1] : null;
        return null;
      },
      create: async (args: any) => {
        state.writes.push({ table: 'tripChangeLog', args });
        const row = { id: `undo-log-${state.logs.length + 1}`, ...args.data, createdAt: new Date() };
        state.logs.push(row);
        return row;
      },
      findMany: async () => [],
    },
    auditLog: {
      findFirst: async (args: any) => {
        if (args?.where?.action === 'CAR_REASSIGNED') return state.reassignAudit;
        return null;
      },
      findMany: async () => [],
    },
    carExpense: {
      count: async () => Number(over.expenseCount ?? 0),
    },
    ferryTrip: {
      findFirst: async () => over.openFerry ?? null,
    },
    systemSetting: {
      findUnique: async () => null,
    },
    $queryRawUnsafe: async (sql: string) => {
      state.writes.push({ table: '$queryRawUnsafe', sql });
      return [];
    },
    $transaction: async (fn: any) => {
      state.transactionStarted = true;
      return fn(prisma);
    },
    auditLogTable: {
      findFirst: async () => null,
      findMany: async () => [],
    },
  };

  const telegram: any = {
    forgetOdometer: (id: any) => {
      if (over.forgetThrows) throw new Error('forgetOdometer failed');
      state.tgCalls.push(['forgetOdometer', id]);
    },
    retireDriverCard: async (...args: any[]) => {
      state.tgCalls.push(['retireDriverCard', ...args]);
      return true;
    },
    retractOpenDriverLegCards: async (...args: any[]) => {
      state.tgCalls.push(['retractOpenDriverLegCards', ...args]);
      return 1;
    },
    sendAssignment: async (...args: any[]) => {
      state.tgCalls.push(['sendAssignment', ...args]);
      return { sent: true };
    },
    refreshRequesterAfterChange: async (...args: any[]) => {
      state.tgCalls.push(['refreshRequesterAfterChange', ...args]);
      return true;
    },
  };
  const audit = {
    log: async (entry: any) => {
      state.audits.push(entry);
      return entry;
    },
  };
  const eventsBus = {
    publish: (topic: string, payload: any) => {
      state.events.push({ topic, payload });
    },
  };
  const svc: any = new CarsService(
    prisma,
    {} as any,
    {} as any,
    { create: async () => null } as any,
    audit as any,
    telegram as any,
    { fleetBufferMinutes: async () => 30 } as any,
    eventsBus as any,
  );
  return { svc, state, prisma, requestStatus };
}

async function codeOf(fn: () => Promise<unknown>) {
  try {
    await fn();
    return null;
  } catch (e: any) {
    const res = e?.getResponse?.();
    return {
      status: e?.getStatus?.(),
      message: typeof res === 'string' ? res : (res?.message ?? e?.message),
    };
  }
}

function assertNoBusinessWrites(state: any, label: string) {
  const business = state.writes.filter((w: any) => w.table !== '$queryRawUnsafe');
  assert.strictEqual(business.length, 0, `${label}: no business writes`);
  assert.strictEqual(state.audits.length, 0, `${label}: no audit`);
  assert.strictEqual(state.logs.length, 1, `${label}: history untouched`);
}

async function main() {
  console.log('Stage 6B — admin-only undo of driver/vehicle change');

  await test('REASSIGN undo restores old vehicle/driver/leg, cancels new leg, audits, logs, cards, SSE', async () => {
    const h = buildWorld('REASSIGN');
    const res = await h.svc.undoLastChange(REQ, ACTOR, '  wrong driver selected  ');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.requestId, REQ);
    assert.strictEqual(res.assignmentId, ASG);
    assert.strictEqual(res.restoredLegId, 'leg1');
    assert.strictEqual(res.restoredVehicleId, 'v1');
    assert.strictEqual(res.restoredDriverId, 'd1');
    assert.strictEqual(res.cancelledLegId, 'leg2');
    assert.strictEqual(res.cancelledVehicleId, 'v2');
    assert.strictEqual(res.cancelledDriverId, 'd2');
    assert.strictEqual(res.auditAction, 'CAR_REASSIGN_UNDONE');
    assert.strictEqual(h.state.transactionStarted, true);

    assert.strictEqual(h.state.assignment.activeLegId, 'leg1');
    assert.strictEqual(h.state.assignment.releasedAt, null, 'restored assignment is live, not released from the stale old-leg snapshot');
    assert.strictEqual(h.state.assignment.vehicleId, 'v1');
    assert.strictEqual(h.state.assignment.driverId, 'd1');
    assert.strictEqual(h.state.assignment.driverNotedAt.getTime(), T0.getTime());
    assert.strictEqual(h.state.assignment.telegramMessageId, 'old-msg-100');
    assert.strictEqual(h.state.assignment.odoNudgeAt, null);
    assert.strictEqual(h.state.assignment.estimatedReturnAt.getTime(), CURRENT_ETA.getTime(), 'current requester ETA preserved');
    assert.strictEqual(h.state.assignment.requesterDelayMinutes, 15, 'current requester delay preserved');
    assert.strictEqual(h.state.assignment.requesterCardMessageId, 'new-req-card');

    assert.strictEqual(h.state.legs.leg1.status, 'NOTED');
    assert.strictEqual(h.state.legs.leg1.odoStatus, 'ACTIVE');
    assert.strictEqual(h.state.legs.leg1.releasedAt, null);
    assert.strictEqual(h.state.legs.leg2.status, 'CANCELLED');
    assert.strictEqual(h.state.legs.leg2.odoStatus, 'RELEASED');
    assert.ok(h.state.legs.leg2.releasedAt instanceof Date);
    assert.strictEqual(h.state.legs.leg2.handoverFromLegId, null, 'cancelled leg history kept');

    assert.strictEqual(h.state.carReq.vehicleId, 'v1');
    assert.strictEqual(h.state.carReq.driverId, 'd1');
    assert.strictEqual(h.state.carReq.sharedTripId, null);

    assert.strictEqual(h.state.trip.legId, 'leg1');
    assert.strictEqual(h.state.trip.status, 'NOT_STARTED');
    assert.strictEqual(h.state.trip.startMileage, null);
    assert.strictEqual(h.state.trip.endMileage, null);
    assert.strictEqual(h.state.trip.startedAt, null);
    assert.strictEqual(h.state.trip.completedAt, null);

    assert.strictEqual(h.state.vehicles.v1.status, 'IN_USE');
    assert.strictEqual(h.state.vehicles.v2.status, 'AVAILABLE');
    assert.strictEqual(h.state.drivers.d1.status, 'ON_TRIP');
    assert.strictEqual(h.state.drivers.d2.status, 'AVAILABLE');

    assert.strictEqual(h.state.logs.length, 2, 'history is appended, never deleted');
    const undoLog = h.state.logs[1];
    assert.strictEqual(undoLog.changeType, 'UNDO_CHANGE');
    assert.strictEqual(undoLog.legId, 'leg1');
    assert.strictEqual(undoLog.oldLegId, 'leg2');
    assert.strictEqual(undoLog.newLegId, 'leg1');
    assert.strictEqual(undoLog.actorId, ACTOR.userId);
    assert.strictEqual(undoLog.actorName, ACTOR.username);
    assert.strictEqual(undoLog.reason, 'wrong driver selected');
    assert.strictEqual(undoLog.before.changeType, 'REASSIGN');

    assert.strictEqual(h.state.audits.length, 1);
    const a = h.state.audits[0];
    assert.strictEqual(a.action, 'CAR_REASSIGN_UNDONE');
    assert.strictEqual(a.module, 'CARS');
    assert.strictEqual(a.recordId, REQ);
    assert.strictEqual(a.userId, ACTOR.userId);
    assert.strictEqual(a.username, ACTOR.username);
    assert.strictEqual(a.oldValue.vehicleId, 'v2');
    assert.strictEqual(a.newValue.vehicleId, 'v1');
    assert.strictEqual(a.newValue.driverId, 'd1');
    assert.strictEqual(a.newValue.cancelledLegId, 'leg2');
    assert.strictEqual(a.newValue.reason, 'wrong driver selected');
    assert.strictEqual(a.newValue.restoredStatus, 'NOTED');
    assert.strictEqual(a.newValue.undoLogId, undoLog.id);

    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'forgetOdometer' && c[1] === ASG));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'retireDriverCard' && c[1] === 'd2' && c[2] === 'new-msg-200'));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'retireDriverCard' && c[1] === 'd1' && c[2] === 'old-msg-100'));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'retractOpenDriverLegCards' && c[1] === ASG));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'sendAssignment' && c[1] === ASG));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'refreshRequesterAfterChange' && c[1] === ASG && c[2] === CURRENT_ETA));
    assert.ok(h.state.events.some((e: any) => e.topic === 'assignment.updated' && e.payload.requestId === REQ));
    assert.ok(h.state.events.some((e: any) => e.topic === 'request.updated' && e.payload.requestId === REQ));
    assert.ok(h.state.events.some((e: any) => e.topic === 'driver.updated' && e.payload.driverId === 'd1'));
    assert.ok(h.state.events.some((e: any) => e.topic === 'driver.updated' && e.payload.driverId === 'd2'));
  });

  await test('DRIVER_TAKEOVER undo restores old Ready leg and old driver; inherited Noted/Ready stamps allowed', async () => {
    const h = buildWorld('DRIVER_TAKEOVER');
    const res = await h.svc.undoLastChange(REQ, ACTOR, 'takeover clicked by mistake');
    assert.strictEqual(res.restoredLegId, 'leg1');
    assert.strictEqual(res.restoredVehicleId, 'v1');
    assert.strictEqual(res.restoredDriverId, 'd1');
    assert.strictEqual(h.state.legs.leg1.status, 'READY');
    assert.strictEqual(h.state.legs.leg1.odoStatus, 'ACTIVE');
    assert.strictEqual(h.state.legs.leg1.releasedAt, null);
    assert.strictEqual(h.state.legs.leg2.status, 'CANCELLED');
    assert.strictEqual(h.state.legs.leg2.odoStatus, 'RELEASED');
    assert.strictEqual(h.state.assignment.activeLegId, 'leg1');
    assert.strictEqual(h.state.assignment.driverId, 'd1');
    assert.strictEqual(h.state.assignment.vehicleId, 'v1');
    assert.strictEqual(h.state.assignment.startOdoKm, 1000);
    assert.strictEqual(h.state.trip.status, 'NOT_STARTED');
    assert.strictEqual(h.state.trip.startMileage, 1000);
    assert.strictEqual(h.state.vehicles.v1.status, 'IN_USE');
    assert.strictEqual(h.state.drivers.d1.status, 'ON_TRIP');
    assert.strictEqual(h.state.drivers.d2.status, 'AVAILABLE');
    assert.strictEqual(h.state.audits[0].newValue.restoredStatus, 'READY');
    assert.strictEqual(h.state.audits[0].newValue.priorChangeType, 'DRIVER_TAKEOVER');
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'sendAssignment'));
  });

  await test('DRIVER_HANDOVER undo restores STARTED trip / old DEPARTED leg and retracts handover cards', async () => {
    const h = buildWorld('DRIVER_HANDOVER');
    const res = await h.svc.undoLastChange(REQ, ACTOR, 'handover started too early');
    assert.strictEqual(res.restoredLegId, 'leg1');
    assert.strictEqual(h.state.legs.leg1.status, 'DEPARTED');
    assert.strictEqual(h.state.legs.leg1.odoStatus, 'ACTIVE');
    assert.strictEqual(h.state.legs.leg1.releasedAt, null);
    assert.strictEqual(h.state.legs.leg2.status, 'CANCELLED');
    assert.strictEqual(h.state.assignment.activeLegId, 'leg1');
    assert.strictEqual(h.state.assignment.driverId, 'd1');
    assert.strictEqual(h.state.assignment.vehicleId, 'v1');
    assert.strictEqual(h.state.assignment.driverNotedAt.getTime(), T0.getTime());
    assert.strictEqual(h.state.assignment.departedAt.getTime(), DEPARTED_AT.getTime());
    assert.strictEqual(h.state.trip.status, 'STARTED');
    assert.strictEqual(h.state.trip.legId, 'leg1');
    assert.strictEqual(h.state.trip.startMileage, 1000);
    assert.strictEqual(h.state.trip.startedAt.getTime(), DEPARTED_AT.getTime());
    assert.strictEqual(h.state.vehicles.v1.status, 'IN_USE');
    assert.strictEqual(h.state.drivers.d1.status, 'ON_TRIP');
    assert.strictEqual(h.state.drivers.d2.status, 'AVAILABLE');
    assert.strictEqual(h.state.audits[0].newValue.restoredStatus, 'DEPARTED');
    assert.strictEqual(h.state.audits[0].newValue.priorChangeType, 'DRIVER_HANDOVER');
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'retractOpenDriverLegCards' && c[1] === ASG));
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'sendAssignment'));
  });

  await test('VEHICLE_DRIVER_CHANGE (SWAP) undo restores old RETURNING leg to DEPARTED and STARTED trip', async () => {
    const h = buildWorld('VEHICLE_DRIVER_CHANGE');
    const res = await h.svc.undoLastChange(REQ, ACTOR, 'swap was wrong vehicle');
    assert.strictEqual(res.restoredLegId, 'leg1');
    assert.strictEqual(res.restoredVehicleId, 'v1');
    assert.strictEqual(res.restoredDriverId, 'd1');
    assert.strictEqual(h.state.legs.leg1.status, 'DEPARTED');
    assert.strictEqual(h.state.legs.leg1.odoStatus, 'ACTIVE');
    assert.strictEqual(h.state.legs.leg1.releasedAt, null);
    assert.strictEqual(h.state.legs.leg2.status, 'CANCELLED');
    assert.strictEqual(h.state.legs.leg2.odoStatus, 'RELEASED');
    assert.strictEqual(h.state.assignment.activeLegId, 'leg1');
    assert.strictEqual(h.state.assignment.vehicleId, 'v1');
    assert.strictEqual(h.state.assignment.driverId, 'd1');
    assert.strictEqual(h.state.assignment.departedAt.getTime(), DEPARTED_AT.getTime());
    assert.strictEqual(h.state.carReq.vehicleId, 'v1');
    assert.strictEqual(h.state.carReq.driverId, 'd1');
    assert.strictEqual(h.state.trip.status, 'STARTED');
    assert.strictEqual(h.state.trip.legId, 'leg1');
    assert.strictEqual(h.state.trip.startMileage, 1000);
    assert.strictEqual(h.state.vehicles.v1.status, 'IN_USE');
    assert.strictEqual(h.state.vehicles.v2.status, 'AVAILABLE');
    assert.strictEqual(h.state.drivers.d1.status, 'ON_TRIP');
    assert.strictEqual(h.state.drivers.d2.status, 'AVAILABLE');
    assert.strictEqual(h.state.audits[0].newValue.restoredStatus, 'DEPARTED');
    assert.strictEqual(h.state.audits[0].oldValue.changeType, 'VEHICLE_DRIVER_CHANGE');
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'sendAssignment'));
  });

  await test('undo is refused when the new driver has acted or the new leg progressed', async () => {
    const cases: Array<{ name: string; world: () => World; match: RegExp }> = [
      {
        name: 'new driver Noted on fresh reassign',
        world: () => buildWorld('REASSIGN', { newLeg: { driverNotedAt: new Date('2026-12-31T03:05:00.000Z') } }),
        match: /Noted/,
      },
      {
        name: 'new driver different Noted on takeover',
        world: () => buildWorld('DRIVER_TAKEOVER', { newLeg: { driverNotedAt: new Date('2026-12-31T03:05:00.000Z') } }),
        match: /Noted/,
      },
      {
        name: 'new driver Ready/arrived',
        world: () => buildWorld('DRIVER_HANDOVER', { newLeg: { driverArrivedAt: new Date('2026-12-31T03:05:00.000Z') } }),
        match: /Ready/,
      },
      {
        name: 'new leg started odometer on reassign',
        world: () => buildWorld('REASSIGN', { newLeg: { startOdoKm: 1000, startOdoAt: T0 } }),
        match: /started/,
      },
      {
        name: 'new leg started odometer on swap',
        world: () => buildWorld('VEHICLE_DRIVER_CHANGE', { newLeg: { startOdoKm: 1000 } }),
        match: /started/,
      },
      {
        name: 'takeover already done',
        world: () => buildWorld('DRIVER_TAKEOVER', { newLeg: { takeoverAt: new Date('2026-12-31T03:05:00.000Z') } }),
        match: /Take Over/,
      },
      {
        name: 'handover odometer started',
        world: () => buildWorld('DRIVER_HANDOVER', { newLeg: { handoverOdoKm: 1200 } }),
        match: /Take Over \/ Hand Over/,
      },
      {
        name: 'new leg pending odometer',
        world: () => buildWorld('REASSIGN', { newLeg: { pendingOdoStage: 'READY' } }),
        match: /pending odometer/,
      },
      {
        name: 'new leg expense',
        world: () => buildWorld('REASSIGN', { expenseCount: 1 }),
        match: /expense/,
      },
    ];
    for (const c of cases) {
      const h = c.world();
      const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, 'try undo'));
      assert.ok(err, `${c.name}: must fail`);
      assert.strictEqual(err!.status, 409, `${c.name}: 409`);
      assert.match(String(err!.message), c.match, `${c.name}: reason`);
      assertNoBusinessWrites(h.state, c.name);
    }
  });

  await test('undo is refused when the old leg already returned or handover completed', async () => {
    const cases: Array<{ name: string; world: () => World; match: RegExp }> = [
      {
        name: 'old leg end odometer recorded',
        world: () => buildWorld('DRIVER_HANDOVER', { oldLeg: { endOdoKm: 1500 } }),
        match: /old leg.*return or handover/,
      },
      {
        name: 'old leg Back at Office recorded',
        world: () => buildWorld('VEHICLE_DRIVER_CHANGE', { oldLeg: { driverBackAtOfficeAt: new Date('2026-12-31T03:10:00.000Z') } }),
        match: /old leg.*return or handover/,
      },
      {
        name: 'old leg handover confirmed',
        world: () => buildWorld('DRIVER_HANDOVER', { oldLeg: { handoverConfirmedAt: new Date('2026-12-31T03:10:00.000Z') } }),
        match: /old leg.*return or handover/,
      },
      {
        name: 'old leg already COMPLETED (SWAP)',
        world: () => buildWorld('VEHICLE_DRIVER_CHANGE', { oldLeg: { status: 'COMPLETED' } }),
        match: /old leg is COMPLETED/,
      },
      {
        name: 'assignment Back at Office already recorded',
        world: () => buildWorld('REASSIGN', { assignment: { driverBackAtOfficeAt: new Date('2026-12-31T03:10:00.000Z') } }),
        match: /Back at Office or the return odometer/,
      },
      {
        name: 'new leg end odometer recorded',
        world: () => buildWorld('REASSIGN', { newLeg: { endOdoKm: 1400 } }),
        match: /new leg already has a return reading/,
      },
      {
        name: 'trip COMPLETED',
        world: () => buildWorld('REASSIGN', { trip: { status: 'COMPLETED' } }),
        match: /Trip is COMPLETED/,
      },
    ];
    for (const c of cases) {
      const h = c.world();
      const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, 'try undo'));
      assert.ok(err, `${c.name}: must fail`);
      assert.strictEqual(err!.status, 409, `${c.name}: 409`);
      assert.match(String(err!.message), c.match, `${c.name}: reason`);
      assertNoBusinessWrites(h.state, c.name);
    }
  });

  await test('undo is refused for shared split, initial assignment, newer/undone changes, wrong status, flag off', async () => {
    const cases: Array<{ name: string; world: () => World; match: RegExp; status?: number; setup?: () => void; cleanup?: () => void }> = [
      {
        name: 'shared group audit split change',
        world: () => buildWorld('REASSIGN', { auditNewValue: { sharedSplit: true } }),
        match: /shared group/,
      },
      {
        name: 'request still in shared group',
        world: () => buildWorld('REASSIGN', { sharedTripId: 'shared-1' }),
        match: /shared group/,
      },
      {
        name: 'initial assignment without CAR_REASSIGNED audit',
        world: () => buildWorld('REASSIGN', { reassignAudit: null }),
        match: /No recent driver\/vehicle change/,
      },
      {
        name: 'reassign audit older than change log',
        world: () => buildWorld('REASSIGN', { auditAt: new Date('2026-12-31T02:59:00.000Z') }),
        match: /No recent driver\/vehicle change/,
      },
      {
        name: 'non-undoable change type (initial-create style log)',
        world: () => buildWorld('REASSIGN', { latestLog: { changeType: 'CREATED' } }),
        match: /No recent driver\/vehicle change/,
      },
      {
        name: 'newer change already made',
        world: () => buildWorld('REASSIGN', { latestLog: { newLegId: 'leg3', legId: 'leg3' } }),
        match: /newer change/,
      },
      {
        name: 'latest change already UNDO_CHANGE',
        world: () => buildWorld('REASSIGN', { latestLog: { changeType: 'UNDO_CHANGE' } }),
        match: /already undone/,
      },
      {
        name: 'request not IN_PROGRESS',
        world: () => buildWorld('REASSIGN', { requestStatus: 'COMPLETED' }),
        match: /Only IN_PROGRESS/,
        status: 400,
      },
      {
        name: 'leg model flag off',
        world: () => buildWorld('REASSIGN'),
        match: /leg model is disabled/,
        setup: () => {
          delete process.env.CAR_LEG_MODEL;
        },
        cleanup: () => {
          process.env.CAR_LEG_MODEL = '1';
        },
      },
    ];
    for (const c of cases) {
      const h = c.world();
      c.setup?.();
      const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, 'try undo'));
      c.cleanup?.();
      assert.ok(err, `${c.name}: must fail`);
      assert.strictEqual(err!.status, c.status ?? 409, `${c.name}: status`);
      assert.match(String(err!.message), c.match, `${c.name}: reason`);
      assertNoBusinessWrites(h.state, c.name);
    }
  });

  await test('reason is mandatory and trimmed to 1–500 characters (no writes)', async () => {
    for (const bad of [undefined, '', '   ', 'x'.repeat(501)]) {
      const h = buildWorld('REASSIGN');
      const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, bad as any));
      assert.ok(err, 'must fail');
      assert.strictEqual(err!.status, 400);
      assert.match(String(err!.message), /reason/i);
      assert.strictEqual(h.state.transactionStarted, false, 'fails before transaction');
      assertNoBusinessWrites(h.state, 'reason guard');
    }
  });

  await test('old/new vehicle or driver busy, maintenance, ferry, or returning leg blocks undo; no writes', async () => {
    const cases: Array<{ name: string; world: () => World; match: RegExp }> = [
      {
        name: 'old vehicle in maintenance',
        world: () => buildWorld('REASSIGN', { vehicles: { v1: { status: 'UNDER_MAINTENANCE' } } }),
        match: /Previous vehicle V1 is UNDER_MAINTENANCE/,
      },
      {
        name: 'old vehicle on another live request',
        world: () => buildWorld('REASSIGN', { otherRequestsByVehicle: { v1: 1 } }),
        match: /Previous vehicle V1 is used by another live trip/,
      },
      {
        name: 'old vehicle on another live assignment',
        world: () => buildWorld('REASSIGN', { otherAssignmentsByVehicle: { v1: 1 } }),
        match: /Previous vehicle V1 is used by another live trip/,
      },
      {
        name: 'old vehicle on open ferry',
        world: () => buildWorld('REASSIGN', { openFerry: { id: 'f1' } }),
        match: /Previous vehicle V1 is out on an open ferry trip/,
      },
      {
        name: 'old vehicle returning on another leg',
        world: () => buildWorld('REASSIGN', { otherReturningLeg: { id: 'legx', vehicleId: 'v1', driverId: 'dx', status: 'RETURNING', driverBackAtOfficeAt: null } }),
        match: /Previous vehicle V1 is still returning/,
      },
      {
        name: 'old driver on another live request',
        world: () => buildWorld('REASSIGN', { otherRequestsByDriver: { d1: 1 } }),
        match: /Previous driver Old Driver is assigned to another live trip/,
      },
      {
        name: 'old driver returning on another leg',
        world: () => buildWorld('REASSIGN', { otherReturningLeg: { id: 'legy', vehicleId: 'vy', driverId: 'd1', status: 'RETURNING', driverBackAtOfficeAt: null } }),
        match: /Previous driver Old Driver is still returning/,
      },
      {
        name: 'new vehicle busy',
        world: () => buildWorld('REASSIGN', { otherRequestsByVehicle: { v2: 1 } }),
        match: /Current vehicle V2 is used by another live trip/,
      },
      {
        name: 'new driver busy',
        world: () => buildWorld('REASSIGN', { otherRequestsByDriver: { d2: 1 } }),
        match: /Current driver New Driver is assigned to another live trip/,
      },
    ];
    for (const c of cases) {
      const h = c.world();
      const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, 'try undo'));
      assert.ok(err, `${c.name}: must fail`);
      assert.strictEqual(err!.status, 409, `${c.name}: 409`);
      assert.match(String(err!.message), c.match, `${c.name}: reason`);
      assertNoBusinessWrites(h.state, c.name);
    }
  });

  await test('second undo click returns 409 and makes no further writes', async () => {
    const h = buildWorld('REASSIGN');
    await h.svc.undoLastChange(REQ, ACTOR, 'first undo');
    const businessWrites = () => h.state.writes.filter((w: any) => w.table !== '$queryRawUnsafe').length;
    const writesAfterFirst = businessWrites();
    const auditsAfterFirst = h.state.audits.length;
    const logsAfterFirst = h.state.logs.length;
    assert.strictEqual(logsAfterFirst, 2);
    const err = await codeOf(() => h.svc.undoLastChange(REQ, ACTOR, 'second undo'));
    assert.ok(err);
    assert.strictEqual(err!.status, 409);
    assert.match(String(err!.message), /already undone/);
    assert.strictEqual(businessWrites(), writesAfterFirst);
    assert.strictEqual(h.state.audits.length, auditsAfterFirst);
    assert.strictEqual(h.state.logs.length, logsAfterFirst);
  });

  await test('undoChangeVerdict returns allowed names/changeType and reason when blocked', async () => {
    const ok = buildWorld('REASSIGN');
    const verdict = await ok.svc.undoChangeVerdict(REQ);
    assert.deepStrictEqual(verdict, {
      allowed: true,
      oldVehicleNo: 'V1',
      oldDriverName: 'Old Driver',
      newVehicleNo: 'V2',
      newDriverName: 'New Driver',
      changeType: 'REASSIGN',
    });
    const swap = buildWorld('VEHICLE_DRIVER_CHANGE');
    const swapVerdict = await swap.svc.undoChangeVerdict(REQ);
    assert.strictEqual(swapVerdict.allowed, true);
    assert.strictEqual(swapVerdict.changeType, 'VEHICLE_DRIVER_CHANGE');

    const blocked = buildWorld('REASSIGN', { newLeg: { driverNotedAt: new Date('2026-12-31T03:05:00.000Z') } });
    const denied = await blocked.svc.undoChangeVerdict(REQ);
    assert.strictEqual(denied.allowed, false);
    assert.match(String(denied.reason), /Noted/);
  });

  await test('restored old status follows mode/stamps when the before snapshot is stale', async () => {
    const h = buildWorld('VEHICLE_DRIVER_CHANGE', {
      latestLog: { before: { status: 'READY', vehicleId: 'v1', driverId: 'd1', tripInstruction: 'old instruction' } },
    });
    const res = await h.svc.undoLastChange(REQ, ACTOR, 'stale snapshot');
    assert.strictEqual(res.restoredLegId, 'leg1');
    assert.strictEqual(h.state.legs.leg1.status, 'DEPARTED');
    assert.strictEqual(h.state.trip.status, 'STARTED');
    assert.strictEqual(h.state.audits[0].newValue.restoredStatus, 'DEPARTED');
  });

  await test('post-commit notification failure does not fail the committed undo', async () => {
    const h = buildWorld('REASSIGN', { forgetThrows: true });
    const res = await h.svc.undoLastChange(REQ, ACTOR, 'notification failure');
    assert.strictEqual(res.success, true);
    assert.strictEqual(h.state.assignment.activeLegId, 'leg1');
    assert.strictEqual(h.state.legs.leg2.status, 'CANCELLED');
    assert.strictEqual(h.state.audits.length, 1);
    assert.ok(h.state.tgCalls.some((c: any) => c[0] === 'sendAssignment'), 'later post-commit steps still run');
  });

  await test('findByRequest attaches canUndoChange verdict (source pin) and audit/filter allowlist includes undo', () => {
    const svcSrc = fs.readFileSync(path.join(__dirname, '../src/cars/cars.service.ts'), 'utf8');
    assert.ok(svcSrc.includes('.canUndoChange = canUndoChange'), 'findByRequest attaches verdict');
    assert.ok(svcSrc.includes("'CAR_REASSIGN_UNDONE'"), 'manualLog allowlist includes undo audit');
    assert.ok(svcSrc.includes("this.audit.log({\n        userId: actor.userId,"), 'undo audit block');
  });

  await test('controller POST requests/:requestId/undo-change requires cars.assign and forwards reason', async () => {
    const meta = Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.undoChange);
    assert.deepStrictEqual(meta, [PERMISSIONS.CARS_ASSIGN]);
    const calls: any[] = [];
    const fake: any = {
      cars: {
        undoLastChange: async (...args: any[]) => {
          calls.push(args);
          return { success: true };
        },
      },
      actor: () => ACTOR,
    };
    const res = await CarsController.prototype.undoChange.call(fake, { user: { id: ACTOR.userId } }, REQ, { reason: '  wrong driver  ' });
    assert.deepStrictEqual(res, { success: true });
    assert.deepStrictEqual(calls[0], [REQ, ACTOR, '  wrong driver  ']);
    await CarsController.prototype.undoChange.call(fake, {}, REQ, undefined);
    assert.deepStrictEqual(calls[1], [REQ, ACTOR, undefined]);
  });

  await test('CarPanel pins the undo button/dialog separately from Back at Office undo', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/CarPanel.tsx'), 'utf8');
    assert.ok(src.includes('canUndoChange?:'), 'payload type');
    assert.ok(src.includes("car?.canUndoChange?.allowed === true"), 'button hidden unless server allows');
    assert.ok(src.includes('Undo last driver/vehicle change?'), 'confirm title');
    assert.ok(src.includes('↩ Undo last driver/vehicle change'), 'button label');
    assert.ok(src.includes('/undo-change'), 'POST path');
    assert.ok(src.includes('Reason (required) — logged in the audit trail'), 'mandatory reason placeholder');
    assert.ok(src.includes('Driver/vehicle change undone — previous assignment restored'), 'toast');
    assert.ok(src.includes("if (e.action === 'CAR_REASSIGN_UNDONE')"), 'trip log mapping');
    assert.ok(src.includes('canSeeFleet && (() =>'), 'disclosure guard');
    assert.ok(src.includes('const canUndoBack ='), 'Back at Office undo kept separate');
    assert.ok(src.includes('const canUndoChange ='), 'change undo computed separately');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
