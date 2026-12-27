/**
 * Plan §23 Phase B — post-departure vehicle + driver swap.
 *
 * Covers:
 *  - reassign() after departure with a different vehicle AND driver:
 *    old leg → RETURNING, new leg opened with changeFromLegId, new vehicle/driver
 *    reserved, old vehicle/driver kept IN_USE/ON_TRIP, trip mirror reset;
 *  - vehicle-only change after departure is refused, old returning leg blocks
 *    a second change, and a driver/vehicle with an open RETURNING leg is busy;
 *  - returnOldLeg(): closes the old leg, frees only when nothing else holds the
 *    old car/driver, completes the request only when the new leg is already done,
 *    validates km/reason/status, records audit + change log + photo;
 *  - guard readers: driver clash, live-driver check, freeVehicleAndDriver,
 *    janitor renormalizeVehicleStatuses.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase8-swap.test.ts
 */
require('reflect-metadata');
const assert = require('assert');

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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

process.env.CAR_LEG_MODEL = '1';

const { CarsService } = require('../src/cars/cars.service');
const { FerryService } = require('../src/cars/ferry.service');
const { freeVehicleAndDriver } = require('../src/telegram/telegram.service');
const { findDriverClash } = require('../src/cars/driver-clash.util');
const { driverLiveAssignment } = require('../src/cars/driver-live.util');
const { renormalizeVehicleStatuses } = require('../src/cars/janitor.util');

const ACTOR = { userId: 'u9', username: 'admin' };

function buildSwapMock(opts: { noTrip?: boolean } = {}) {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const tgCalls: any[] = [];
  const notified: any[] = [];
  const vehicleUpdates: any[] = [];
  const driverUpdates: any[] = [];
  const requestUpdates: any[] = [];
  const docUpdates: any[] = [];
  const tripUpdates: any[] = [];
  const t0 = new Date('2026-12-28T02:00:00Z');
  const departedAt = new Date('2026-12-28T02:30:00Z');

  const drivers: any = {
    d1: { id: 'd1', name: 'Old Driver', telegramChatId: '1111', status: 'ON_TRIP' },
    d2: { id: 'd2', name: 'New Driver', telegramChatId: '2222', employee: { user: { id: 'u5' } }, status: 'AVAILABLE' },
    d3: { id: 'd3', name: 'Third Driver', telegramChatId: '3333', status: 'AVAILABLE' },
  };
  const vehicles: any = {
    v1: { id: 'v1', vehicleNo: 'V1', brandModel: 'Probox', status: 'IN_USE', currentMileage: 1000 },
    v2: { id: 'v2', vehicleNo: 'V2', brandModel: 'Starex', status: 'AVAILABLE', currentMileage: 2000 },
    v3: { id: 'v3', vehicleNo: 'V3', brandModel: 'Hiace', status: 'AVAILABLE', currentMileage: 3000 },
  };
  const trip: any = opts.noTrip ? null : {
    id: 't1', assignmentId: 'a1', legId: 'leg1', requestId: 'r1',
    status: 'STARTED', startMileage: 1000, endMileage: null,
  };
  const legs: any = {
    leg1: {
      id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1, status: 'DEPARTED', odoStatus: 'ACTIVE',
      vehicleId: 'v1', driverId: 'd1', releasedAt: null,
      driverNotedAt: t0, driverArrivedAt: t0, departedAt, driverBackAtOfficeAt: null,
      startOdoKm: 1000, startOdoPhoto: 'start.jpg', startOdoAt: t0,
      endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
      pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
      telegramMessageId: '100', changeFromLegId: null, handoverFromLegId: null, takeoverAt: null,
    },
  };
  const a: any = {
    id: 'a1', requestId: 'r1', carRequestId: 'cr1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    assignedById: 'u9', assignedAt: t0, driverNotedAt: t0, driverArrivedAt: t0,
    departedAt, driverBackAtOfficeAt: null,
    startOdoKm: 1000, startOdoPhoto: 'start.jpg', startOdoAt: t0,
    endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
    pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
    odoReadKm: null, odoReadAt: null, odoReadSource: null, odoReadConfidence: null, odoCheckedAt: null,
    issueReportedAt: null, issueReason: null, issueLocation: null,
    estimatedReturnAt: null, requesterDelayUntil: null, requesterDelayMinutes: null, requesterDelayAskedAt: null,
    requesterArrivedAt: null, requesterReadyAt: null, requesterEtaCardSentAt: null,
    telegramMessageId: '100', activeLegId: 'leg1',
  };
  let seq = 1;
  const overlay = () => ({
    ...a, trip, activeLeg: legs[a.activeLegId] ?? null,
    driver: drivers[a.driverId] ?? null, vehicle: vehicles[a.vehicleId] ?? null,
  });
  const cr: any = {
    id: 'cr1', requestId: 'r1', sharedTripId: null, driverRequired: true,
    startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z'),
    destination: 'Site', pickupLocation: 'Office',
  };
  const requestDoc = () => ({
    id: 'r1', docNumber: 'CAR-202612-0300', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
    carRequest: {
      ...cr, vehicleId: a.vehicleId, driverId: a.driverId,
      vehicle: vehicles[a.vehicleId], assignment: overlay(),
    },
  });
  const matchingReturningLeg = (where: any) => {
    if (!where || where.status !== 'RETURNING') return null;
    for (const leg of Object.values(legs) as any[]) {
      if (leg.status !== 'RETURNING' || leg.driverBackAtOfficeAt != null) continue;
      if (where.id?.not && leg.id === where.id.not) continue;
      if (where.requestId?.not && leg.requestId === where.requestId.not) continue;
      if (typeof where.vehicleId === 'string' && leg.vehicleId !== where.vehicleId) continue;
      if (typeof where.driverId === 'string' && leg.driverId !== where.driverId) continue;
      return leg;
    }
    return null;
  };
  const legDelegate: any = {
    findFirst: async (args: any) => {
      if (args?.where?.assignmentId) return { seq };
      return matchingReturningLeg(args?.where);
    },
    findMany: async (args: any) => {
      if (args?.where?.requestId && !args.where.status) {
        return Object.values(legs).filter((l: any) => l.requestId === args.where.requestId);
      }
      const leg = matchingReturningLeg(args?.where);
      return leg ? [leg] : [];
    },
    findUnique: async (args: any) => {
      const leg = legs[args.where.id];
      if (!leg) return null;
      return { ...leg, vehicle: vehicles[leg.vehicleId] ?? null, driver: drivers[leg.driverId] ?? null };
    },
    update: async (args: any) => {
      const leg = legs[args.where.id];
      if (!leg) return null;
      Object.assign(leg, args.data ?? {});
      return leg;
    },
    updateMany: async () => ({ count: 0 }),
    create: async (args: any) => {
      seq++;
      const id = `leg${seq}`;
      const leg = { id, seq, ...args.data };
      legs[id] = leg;
      return leg;
    },
  };
  const tx: any = {
    $queryRawUnsafe: async () => [{ ok: 1 }],
    carAssignment: {
      findMany: async () => [],
      count: async () => 0,
      findUnique: async () => overlay(),
      update: async (args: any) => {
        if (args?.data?.activeLegId) a.activeLegId = args.data.activeLegId;
        else Object.assign(a, args?.data ?? {});
        return overlay();
      },
    },
    carRequest: {
      findMany: async () => [],
      count: async () => 0,
      update: async (args: any) => { requestUpdates.push(args); Object.assign(cr, args?.data ?? {}); return {}; },
    },
    requestDocument: { update: async (args: any) => { docUpdates.push(args); return {}; } },
    vehicle: { update: async (args: any) => { vehicleUpdates.push(args); return {}; } },
    driver: { update: async (args: any) => { driverUpdates.push(args); return {}; } },
    ferryTrip: { findFirst: async () => null },
    carTrip: {
      update: async (args: any) => {
        tripUpdates.push(args);
        if (args?.where?.id === 't1' || args?.where?.assignmentId === 'a1') Object.assign(trip, args?.data ?? {});
        return trip;
      },
    },
    carTripLeg: legDelegate,
    asset: {
      findUnique: async () => null,
      create: async (args: any) => ({ id: 'ast1', assetCode: args.data.assetCode }),
      update: async () => ({}),
    },
    maintenanceRecord: { create: async () => ({ id: 'mr1' }) },
    carExpense: { updateMany: async () => ({ count: 0 }) },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: `log${changeLogs.length}` }; } },
  };
  const prisma: any = {
    requestDocument: { findUnique: async () => requestDoc() },
    vehicle: { findUnique: async (args: any) => vehicles[args.where.id] ?? null },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async (args: any) => drivers[args.where.id] ?? null },
    carRequest: { findFirst: async () => null, findMany: async () => [] },
    carAssignment: { findUnique: async () => overlay(), findMany: async () => [], count: async () => 0 },
    carTripLeg: legDelegate,
    ferryTrip: { findFirst: async () => null },
    systemSetting: { findUnique: async () => ({ value: '1' }) },
    $transaction: async (fn: any) => fn(tx),
  };
  const notifications = {
    notify: async (n: any) => { notified.push(n); return n; },
    notifyMany: async () => {},
    findMany: async () => [],
  };
  const telegram: any = {
    sendAssignment: async (...args: any[]) => { tgCalls.push(['sendAssignment', ...args]); },
    repaintDriverCards: async (...args: any[]) => { tgCalls.push(['repaintDriverCards', ...args]); },
    notifyDriverOfReassign: async (...args: any[]) => { tgCalls.push(['notifyDriverOfReassign', ...args]); },
    forgetOdometer: () => {},
    mirrorToUser: async () => ({}),
    refreshRequesterAfterChange: async (...args: any[]) => { tgCalls.push(['refreshRequesterAfterChange', ...args]); },
    sendHandoverRequest: async (...args: any[]) => { tgCalls.push(['sendHandoverRequest', ...args]); },
    retireDriverCard: async (...args: any[]) => { tgCalls.push(['retireDriverCard', ...args]); },
    driverTemplates: async () => ({}),
    sendLegReturnCard: async (...args: any[]) => { tgCalls.push(['sendLegReturnCard', ...args]); },
  };
  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => ['u2', 'u9'] } as any,
    { next: async () => 'MRC-2612-0001' } as any,
    notifications as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    telegram, {} as any, { publish: () => undefined } as any,
  );
  svc.driverClash = async () => null;
  svc.push = () => undefined;
  svc.assertDispatchCompliant = async () => undefined;
  svc.odoCapture = { storePhoto: async () => ({ stored: 'saved.jpg', replaced: null }) };
  return { svc, prisma, tx, legs, a, trip, cr, drivers, vehicles, audits, changeLogs, tgCalls, notified, vehicleUpdates, driverUpdates, requestUpdates, docUpdates, tripUpdates };
}

function buildReturnMock(opts: { newLegDone?: boolean } = {}) {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const notified: any[] = [];
  const vehicleUpdates: any[] = [];
  const driverUpdates: any[] = [];
  const requestUpdates: any[] = [];
  const docUpdates: any[] = [];
  const assignmentUpdates: any[] = [];
  const countQueries: any[] = [];
  const t0 = new Date('2026-12-28T02:00:00Z');
  const departedAt = new Date('2026-12-28T02:30:00Z');
  const doneAt = new Date('2026-12-28T06:00:00Z');
  const leg: any = {
    id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1, status: 'RETURNING', odoStatus: 'ACTIVE',
    vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    driverNotedAt: t0, driverArrivedAt: t0, departedAt, driverBackAtOfficeAt: null,
    startOdoKm: 1000, startOdoPhoto: 'start.jpg', startOdoAt: t0,
    endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
    pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
  };
  const a: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v2', driverId: 'd2',
    releasedAt: opts.newLegDone ? doneAt : null,
    driverBackAtOfficeAt: opts.newLegDone ? doneAt : null,
    endOdoAt: opts.newLegDone ? doneAt : null,
    endOdoKm: opts.newLegDone ? 1400 : null,
    activeLegId: 'leg2',
    trip: { status: opts.newLegDone ? 'COMPLETED' : 'NOT_STARTED' },
  };
  const req: any = { id: 'r1', docNumber: 'CAR-202612-0301', status: 'IN_PROGRESS', requesterId: 'u1' };
  const tx: any = {
    carTripLeg: {
      update: async (args: any) => { Object.assign(leg, args.data ?? {}); return leg; },
      findFirst: async (args: any) => {
        if (args?.where?.status === 'RETURNING' && leg.status === 'RETURNING' && leg.driverBackAtOfficeAt == null) {
          return { id: leg.id, status: leg.status, driverBackAtOfficeAt: leg.driverBackAtOfficeAt };
        }
        return null;
      },
      findMany: async () => [],
    },
    vehicle: { update: async (args: any) => { vehicleUpdates.push(args); return {}; } },
    driver: { update: async (args: any) => { driverUpdates.push(args); return {}; } },
    ferryTrip: { findFirst: async () => null },
    carAssignment: {
      count: async (args: any) => { countQueries.push(args); return 0; },
      update: async (args: any) => { assignmentUpdates.push(args); return {}; },
    },
    carRequest: { update: async (args: any) => { requestUpdates.push(args); return {}; } },
    requestDocument: { update: async (args: any) => { docUpdates.push(args); return {}; } },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: 'log1' }; } },
  };
  const prisma: any = {
    carTripLeg: {
      findUnique: async () => ({
        ...leg,
        vehicle: { id: 'v1', vehicleNo: 'V1', currentMileage: 5000 },
        driver: { id: 'd1', name: 'Old Driver' },
        request: req,
        assignment: a,
      }),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  const stampCalls: any[] = [];
  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => [] } as any, {} as any,
    { notify: async (n: any) => { notified.push(n); return n; }, notifyMany: async () => {}, findMany: async () => [] } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    { driverTemplates: async () => ({}), stampLegReturnCard: async (...args: any[]) => { stampCalls.push(args); } } as any,
    {} as any, { publish: () => undefined } as any,
  );
  svc.push = () => undefined;
  svc.odoCapture = { storePhoto: async () => ({ stored: 'saved.jpg', replaced: null }) };
  return { svc, legs: { leg }, leg, a, audits, changeLogs, notified, vehicleUpdates, driverUpdates, requestUpdates, docUpdates, assignmentUpdates, countQueries, stampCalls };
}

function buildOrphanReturnMock() {
  const audits: any[] = [];
  const notified: any[] = [];
  const legUpdates: any[] = [];
  const assignmentUpdates: any[] = [];
  const requestUpdates: any[] = [];
  const docUpdates: any[] = [];
  const tripUpdates: any[] = [];
  const vehicleUpdates: any[] = [];
  const driverUpdates: any[] = [];
  const t0 = new Date('2026-12-28T02:00:00Z');
  const leg: any = {
    id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1, status: 'RETURNING', odoStatus: 'ACTIVE',
    vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    departedAt: t0, driverBackAtOfficeAt: null, startOdoKm: 1000, startOdoPhoto: 'start.jpg',
    endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
  };
  const a: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null, activeLegId: 'leg1',
    trip: { status: 'STARTED' },
  };
  const req: any = { id: 'r1', docNumber: 'CAR-202612-0310', status: 'IN_PROGRESS', requesterId: 'u1', carRequest: { sharedTripId: null } };
  const tx: any = {
    carTripLeg: {
      findFirst: async (args: any) => {
        if (Array.isArray(args?.where?.status?.in)) return null; // no active leg
        if (args?.where?.status === 'RETURNING' && leg.status === 'RETURNING' && leg.driverBackAtOfficeAt == null) return { id: leg.id, status: 'RETURNING', driverBackAtOfficeAt: null };
        return null;
      },
      update: async (args: any) => { legUpdates.push(args); Object.assign(leg, args.data ?? {}); return leg; },
    },
    carAssignment: {
      count: async () => 0,
      update: async (args: any) => { assignmentUpdates.push(args); Object.assign(a, args.data ?? {}); return a; },
    },
    carRequest: { update: async (args: any) => { requestUpdates.push(args); return {}; } },
    requestDocument: { update: async (args: any) => { docUpdates.push(args); return {}; } },
    carTrip: { update: async (args: any) => { tripUpdates.push(args); return {}; } },
    vehicle: { update: async (args: any) => { vehicleUpdates.push(args); return {}; } },
    driver: { update: async (args: any) => { driverUpdates.push(args); return {}; } },
    ferryTrip: { findFirst: async () => null },
    tripChangeLog: { create: async () => ({ id: 'log1' }) },
  };
  const prisma: any = {
    carTripLeg: {
      findUnique: async () => ({
        ...leg, vehicle: { id: 'v1', vehicleNo: 'V1', currentMileage: 5000 },
        driver: { id: 'd1', name: 'Old Driver' }, request: req, assignment: a,
      }),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => [] } as any, {} as any,
    { notify: async (n: any) => { notified.push(n); return n; }, notifyMany: async () => {}, findMany: async () => [] } as any,
    { log: async (e: any) => { audits.push(e); } } as any, { driverTemplates: async () => ({}) } as any, {} as any, { publish: () => undefined } as any,
  );
  svc.push = () => undefined;
  svc.odoCapture = { storePhoto: async () => ({ stored: 'saved.jpg', replaced: null }) };
  return { svc, leg, a, audits, notified, legUpdates, assignmentUpdates, requestUpdates, docUpdates, tripUpdates, vehicleUpdates, driverUpdates };
}

function buildOrphanIncompleteMock(opts: { otherHolder?: boolean; legs?: any[] } = {}) {
  const audits: any[] = [];
  const updates: any = { carRequest: [], requestDocument: [], carAssignment: [], carTrip: [], vehicle: [], driver: [], leg: [] };
  const legs = opts.legs ?? [{ id: 'leg1', vehicleId: 'v1', driverId: 'd1', status: 'RETURNING', driverBackAtOfficeAt: null }];
  const tx: any = {
    carRequest: { count: async () => (opts.otherHolder ? 1 : 0), update: async (args: any) => { updates.carRequest.push(args); return {}; }, findMany: async () => [] },
    carAssignment: { count: async () => (opts.otherHolder ? 1 : 0), update: async (args: any) => { updates.carAssignment.push(args); return {}; } },
    carTrip: { update: async (args: any) => { updates.carTrip.push(args); return {}; } },
    carTripLeg: {
      findMany: async (args: any) => legs.filter((l) => l.status === args?.where?.status),
      findFirst: async () => null,
      update: async (args: any) => {
        updates.leg.push(args);
        const l = legs.find((x) => x.id === args.where.id);
        if (l) Object.assign(l, args.data ?? {});
        return l;
      },
    },
    vehicle: { update: async (args: any) => { updates.vehicle.push(args); return {}; } },
    driver: { update: async (args: any) => { updates.driver.push(args); return {}; } },
    requestDocument: { update: async (args: any) => { updates.requestDocument.push(args); return {}; } },
    ferryTrip: { findFirst: async () => null },
    tripChangeLog: { create: async () => ({ id: 'log1' }) },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0310', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', vehicleId: 'v1', driverId: 'd1', sharedTripId: null,
          assignment: { id: 'a1', releasedAt: null, trip: { status: 'STARTED' } },
        },
      }),
    },
    carTripLeg: { findMany: async () => legs },
    $transaction: async (fn: any) => fn(tx),
  };
  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => [] } as any, { next: async () => 'MRC-2612-0001' } as any,
    { notify: async () => {}, notifyMany: async () => {}, findMany: async () => [] } as any,
    { log: async (e: any) => { audits.push(e); } } as any, {} as any, {} as any, { publish: () => undefined } as any,
  );
  svc.push = () => undefined;
  return { svc, audits, updates, legs };
}

async function main() {
  console.log('\n-- Plan §23 Phase B/C: swap, old-leg return, orphan recovery, busy/out guards --');

  await test('reassign(): departed trip + new vehicle + new driver opens RETURNING old leg and new ASSIGNED leg', async () => {
    const h = buildSwapMock();
    await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Breakdown — swap car and driver' }, ACTOR);

    const oldLeg = h.legs.leg1;
    assert.strictEqual(oldLeg.status, 'RETURNING', 'old leg stays open as RETURNING');
    assert.strictEqual(oldLeg.driverBackAtOfficeAt, null);
    assert.strictEqual(oldLeg.endOdoKm, null);
    assert.strictEqual(oldLeg.vehicleId, 'v1');
    assert.strictEqual(oldLeg.driverId, 'd1');
    assert.strictEqual(oldLeg.startOdoKm, 1000, 'old leg keeps its departure reading');
    assert.strictEqual(oldLeg.releasedAt, null, 'old leg is not released');

    const newLeg = h.legs.leg2;
    assert.ok(newLeg, 'new leg created');
    assert.strictEqual(newLeg.status, 'ASSIGNED');
    assert.strictEqual(newLeg.seq, 2);
    assert.strictEqual(newLeg.vehicleId, 'v2');
    assert.strictEqual(newLeg.driverId, 'd2');
    assert.strictEqual(newLeg.changeFromLegId, 'leg1');
    assert.strictEqual(newLeg.startOdoKm, null, 'new leg starts without an odometer');
    assert.strictEqual(newLeg.endOdoKm, null);

    assert.strictEqual(h.a.vehicleId, 'v2');
    assert.strictEqual(h.a.driverId, 'd2');
    assert.strictEqual(h.a.departedAt, null);
    assert.strictEqual(h.a.startOdoKm, null);
    assert.strictEqual(h.a.activeLegId, 'leg2');

    const reqUpdate = h.requestUpdates[0];
    assert.strictEqual(reqUpdate.data.vehicleId, 'v2');
    assert.strictEqual(reqUpdate.data.driverId, 'd2');

    assert.strictEqual(h.trip.status, 'NOT_STARTED');
    assert.strictEqual(h.trip.startMileage, null);
    assert.strictEqual(h.trip.endMileage, null);

    assert.ok(h.vehicleUpdates.some((u: any) => u.where.id === 'v2' && u.data.status === 'IN_USE'), 'new vehicle reserved');
    assert.ok(!h.vehicleUpdates.some((u: any) => u.where.id === 'v1'), 'old vehicle is NOT freed');
    assert.ok(h.driverUpdates.some((u: any) => u.where.id === 'd2' && u.data.status === 'ON_TRIP'), 'new driver reserved');
    assert.ok(!h.driverUpdates.some((u: any) => u.where.id === 'd1'), 'old driver is NOT freed');

    assert.strictEqual(h.changeLogs.length, 1);
    assert.strictEqual(h.changeLogs[0].changeType, 'VEHICLE_DRIVER_CHANGE');
    assert.strictEqual(h.changeLogs[0].oldLegId, 'leg1');
    assert.strictEqual(h.changeLogs[0].newLegId, 'leg2');
    assert.strictEqual(h.changeLogs[0].reason, 'Breakdown — swap car and driver');

    assert.ok(h.tgCalls.some((c: any) => c[0] === 'sendAssignment' && c[1] === 'a1'), 'new driver gets the assignment card');
    assert.ok(!h.tgCalls.some((c: any) => ['retireDriverCard', 'notifyDriverOfReassign', 'sendHandoverRequest'].includes(c[0])),
      'old driver card is not retired or told their job is off');
    assert.ok(h.tgCalls.some((c: any) => c[0] === 'sendLegReturnCard' && c[1] === 'leg1'), 'old driver gets the leg-return card');
    assert.ok(h.notified.some((n: any) => n.requestId === 'r1'), 'requester is notified');

    const audit = h.audits.find((x: any) => x.action === 'CAR_REASSIGNED');
    assert.ok(audit, 'audit written');
    assert.strictEqual(audit.newValue.handover, 'SWAP');
    assert.strictEqual(audit.newValue.swap, true);
  });

  await test('reassign(): swap also works for a legacy held ride without a trip mirror row', async () => {
    const h = buildSwapMock({ noTrip: true });
    await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'No trip row yet' }, ACTOR);
    assert.strictEqual(h.legs.leg1.status, 'RETURNING');
    assert.strictEqual(h.legs.leg2.status, 'ASSIGNED');
    assert.strictEqual(h.legs.leg2.changeFromLegId, 'leg1');
    assert.strictEqual(h.tripUpdates.length, 0, 'no trip mirror to reset');
  });

  await test('reassign(): after departure a vehicle-only change is still refused', async () => {
    const h = buildSwapMock();
    let err: any = null;
    try {
      await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Car only after departure' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /change both vehicle and driver/i.test(err.message), err?.message);
    assert.strictEqual(h.legs.leg1.status, 'DEPARTED', 'nothing changed');
  });

  await test('reassign(): a request with an open RETURNING leg cannot be changed again', async () => {
    const h = buildSwapMock();
    await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Swap once' }, ACTOR);
    let err: any = null;
    try {
      await h.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd1', reason: 'Swap again too early' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /old vehicle returning/i.test(err.message), err?.message);
  });

  await test('returnOldLeg(): closes the returning leg, frees old car/driver and completes a finished request', async () => {
    const h = buildReturnMock({ newLegDone: true });
    const res = await h.svc.returnOldLeg('leg1', { endOdoKm: 1250, reason: 'Old car back at office', adminOverride: true }, ACTOR);
    assert.deepStrictEqual(res, { success: true, legId: 'leg1', status: 'COMPLETED', completedRequest: true });
    assert.strictEqual(h.leg.status, 'COMPLETED');
    assert.strictEqual(h.leg.odoStatus, 'ACTIVE');
    assert.strictEqual(h.leg.endOdoKm, 1250);
    assert.ok(h.leg.driverBackAtOfficeAt instanceof Date, 'Back at Office stamped');
    assert.strictEqual(h.leg.pendingOdoStage, null);

    const veh = h.vehicleUpdates.find((u: any) => u.where.id === 'v1');
    assert.ok(veh, 'old vehicle updated');
    assert.strictEqual(veh.data.status, 'AVAILABLE');
    assert.strictEqual(veh.data.currentMileage, 5000, 'fleet odometer never lowered');
    const drv = h.driverUpdates.find((u: any) => u.where.id === 'd1');
    assert.ok(drv && drv.data.status === 'AVAILABLE', 'old driver freed');
    assert.ok(h.countQueries.length >= 2, 'old car and driver live-claim counts checked');
    assert.ok(h.countQueries.every((c: any) => Array.isArray(c.where?.request?.status?.in)),
      'only assignments on active requests count as live claims');

    assert.ok(h.requestUpdates.some((u: any) => u.where.requestId === 'r1' && u.data.status === 'COMPLETED'));
    assert.ok(h.docUpdates.some((u: any) => u.where.id === 'r1' && u.data.status === 'COMPLETED'));
    assert.strictEqual(h.changeLogs[0].changeType, 'OLD_LEG_RETURNED');
    const audit = h.audits.find((x: any) => x.action === 'CAR_RETURNING_LEG_BACK');
    assert.ok(audit && audit.newValue.requestCompleted === true);
    assert.ok(audit.newValue.adminOverride === true);
    assert.ok(h.notified.some((n: any) => n.type === 'TRIP_COMPLETED' && n.requestId === 'r1'));
  });

  await test('returnOldLeg(): when the new leg is still running the request stays IN_PROGRESS', async () => {
    const h = buildReturnMock({ newLegDone: false });
    const res = await h.svc.returnOldLeg('leg1', { endOdoKm: 1300, reason: 'Admin override', adminOverride: true }, ACTOR);
    assert.strictEqual(res.completedRequest, false);
    assert.ok(!h.requestUpdates.some((u: any) => u.data?.status === 'COMPLETED'), 'request not completed');
    assert.ok(!h.docUpdates.some((u: any) => u.data?.status === 'COMPLETED'), 'document not completed');
    assert.strictEqual(h.assignmentUpdates.length, 0, 'new assignment untouched');
    assert.strictEqual(h.leg.status, 'COMPLETED');
    const audit = h.audits.find((x: any) => x.action === 'CAR_RETURNING_LEG_BACK');
    assert.ok(audit && audit.newValue.requestCompleted === false);
    assert.ok(!h.notified.some((n: any) => n.type === 'TRIP_COMPLETED'), 'no premature completion notice');
    assert.deepStrictEqual(h.stampCalls[0], ['leg1'], 'old driver return card stamped DONE');
  });

  await test('returnOldLeg(): orphan state closes the old leg, releases the stale assignment and re-opens the request', async () => {
    const h = buildOrphanReturnMock();
    const res = await h.svc.returnOldLeg('leg1', { endOdoKm: 1300, reason: 'Old car back', adminOverride: true }, ACTOR);
    assert.strictEqual(res.status, 'COMPLETED');
    assert.strictEqual(res.completedRequest, false);
    assert.strictEqual(h.leg.status, 'COMPLETED');
    assert.strictEqual(h.leg.endOdoKm, 1300);
    assert.ok(h.leg.driverBackAtOfficeAt instanceof Date);
    assert.ok(h.leg.releasedAt instanceof Date, 'old leg release stamp mirrors the assignment');
    assert.ok(h.assignmentUpdates[0].data.releasedAt instanceof Date, 'stale assignment released');
    assert.deepStrictEqual(h.requestUpdates[0].data, { vehicleId: null, driverId: null, sharedTripId: null, status: 'APPROVED' });
    assert.strictEqual(h.docUpdates[0].data.status, 'APPROVED', 'request goes back to the assign queue');
    assert.strictEqual(h.tripUpdates[0].data.status, 'CANCELLED', 'orphan trip mirror cancelled');
    assert.ok(h.vehicleUpdates.some((u: any) => u.where.id === 'v1' && u.data.status === 'AVAILABLE'), 'old car freed');
    assert.ok(h.driverUpdates.some((u: any) => u.where.id === 'd1' && u.data.status === 'AVAILABLE'), 'old driver freed');
    const audit = h.audits.find((x: any) => x.action === 'CAR_RETURNING_LEG_BACK');
    assert.ok(audit && audit.newValue.releasedAssignment === true);
    assert.ok(!h.notified.some((n: any) => n.type === 'TRIP_COMPLETED'), 'no completion notice');
  });

  await test('markIncomplete(): orphan returning leg is cancelled and old car/driver are freed', async () => {
    const h = buildOrphanIncompleteMock();
    const res = await h.svc.markIncomplete('r1', 'No new car available', ACTOR);
    assert.strictEqual(res.status, 'INCOMPLETE');
    assert.strictEqual(h.legs[0].status, 'CANCELLED');
    assert.ok(h.updates.leg[0].data.releasedAt instanceof Date);
    assert.ok(h.updates.carAssignment[0].data.releasedAt instanceof Date);
    assert.strictEqual(h.updates.carRequest[0].data.status, 'INCOMPLETE');
    assert.strictEqual(h.updates.requestDocument[0].data.status, 'INCOMPLETE');
    assert.ok(h.updates.vehicle.some((u: any) => u.where.id === 'v1' && u.data.status === 'AVAILABLE'), 'old car freed');
    assert.ok(h.updates.driver.some((u: any) => u.where.id === 'd1' && u.data.status === 'AVAILABLE'), 'old driver freed');
    const audit = h.audits.find((a: any) => a.action === 'CAR_REQUEST_INCOMPLETE');
    assert.deepStrictEqual(audit.newValue.cancelledReturningLegs, ['leg1']);

    const held = buildOrphanIncompleteMock({ otherHolder: true });
    await held.svc.markIncomplete('r1', 'No new car available', ACTOR);
    assert.strictEqual(held.legs[0].status, 'CANCELLED');
    assert.ok(!held.updates.vehicle.some((u: any) => u.data.status === 'AVAILABLE'), 'car still held elsewhere is not freed');
    assert.ok(!held.updates.driver.some((u: any) => u.data.status === 'AVAILABLE'), 'driver still held elsewhere is not freed');
  });

  await test('markIncomplete(): a complete swap (old RETURNING + new active leg) is still refused', async () => {
    const h = buildOrphanIncompleteMock({ legs: [
      { id: 'leg1', vehicleId: 'v1', driverId: 'd1', status: 'RETURNING', driverBackAtOfficeAt: null },
      { id: 'leg2', vehicleId: 'v2', driverId: 'd2', status: 'ASSIGNED', driverBackAtOfficeAt: null },
    ] });
    let err: any = null;
    try { await h.svc.markIncomplete('r1', 'No new car available', ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /still returning to office/i.test(err.message), err?.message);
    assert.strictEqual(h.legs[0].status, 'RETURNING', 'nothing is cancelled');
  });

  await test('returnOldLeg(): stores the optional photo on the old leg', async () => {
    const h = buildReturnMock({ newLegDone: false });
    await h.svc.returnOldLeg('leg1', { endOdoKm: 1310, photo: { buffer: Buffer.from('x') } }, ACTOR);
    assert.strictEqual(h.leg.endOdoPhoto, 'saved.jpg');
  });

  await test('returnOldLeg(): validates leg status, km, override reason and existence', async () => {
    const notReturning = buildReturnMock();
    notReturning.leg.status = 'DEPARTED';
    let err: any = null;
    try { await notReturning.svc.returnOldLeg('leg1', { endOdoKm: 1300, reason: 'x', adminOverride: true }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /not returning to office/i.test(err.message), err?.message);

    const lowKm = buildReturnMock();
    err = null;
    try { await lowKm.svc.returnOldLeg('leg1', { endOdoKm: 900, reason: 'x', adminOverride: true }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /cannot be less than the departure reading/i.test(err.message), err?.message);

    const noReason = buildReturnMock();
    err = null;
    try { await noReason.svc.returnOldLeg('leg1', { endOdoKm: 1300, adminOverride: true }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /reason is required/i.test(err.message), err?.message);

    const badKm = buildReturnMock();
    err = null;
    try { await badKm.svc.returnOldLeg('leg1', { endOdoKm: 'abc', reason: 'x', adminOverride: true }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /whole kilometres/i.test(err.message), err?.message);

    const noPhoto = buildReturnMock();
    err = null;
    try { await noPhoto.svc.returnOldLeg('leg1', { endOdoKm: 1300 }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /odometer photo/i.test(err.message), err?.message);

    const missing = buildReturnMock();
    missing.svc.prisma.carTripLeg.findUnique = async () => null;
    err = null;
    try { await missing.svc.returnOldLeg('nope', { endOdoKm: 1300, reason: 'x', adminOverride: true }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 404, err?.message);
  });

  await test('reportIssue() + assignReplacement() work while the old leg is still RETURNING', async () => {
    const h = buildSwapMock();
    await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Swap first' }, ACTOR);
    assert.strictEqual(h.legs.leg1.status, 'RETURNING');
    assert.strictEqual(h.legs.leg2.status, 'ASSIGNED');

    // New car departs, then breaks down before the old car is back at office.
    h.a.departedAt = new Date('2026-12-28T03:00:00Z');
    h.legs.leg2.status = 'DEPARTED';
    const issue = await h.svc.reportIssue('r1', { reason: 'New car broke down', location: 'Road 5' }, ACTOR);
    assert.strictEqual(issue.status, 'WAITING_REPLACEMENT');
    assert.ok(h.a.issueReportedAt instanceof Date);
    assert.strictEqual(h.legs.leg2.status, 'WAITING_REPLACEMENT');
    assert.strictEqual(h.legs.leg1.status, 'RETURNING', 'old returning leg is untouched');

    await h.svc.assignReplacement('r1', { vehicleId: 'v3', driverId: 'd3', reason: 'Replace the replacement' }, ACTOR);
    assert.strictEqual(h.legs.leg1.status, 'RETURNING', 'old returning leg is still RETURNING');
    assert.strictEqual(h.legs.leg2.status, 'RELEASED', 'broken new leg is closed');
    assert.ok(h.legs.leg3, 'replacement leg created');
    assert.strictEqual(h.legs.leg3.status, 'ASSIGNED');
    assert.strictEqual(h.legs.leg3.vehicleId, 'v3');
    assert.strictEqual(h.legs.leg3.driverId, 'd3');
    assert.strictEqual(h.a.vehicleId, 'v3');
    assert.strictEqual(h.a.driverId, 'd3');
    assert.strictEqual(h.a.issueReportedAt, null);
    assert.ok(h.vehicleUpdates.some((u: any) => u.where.id === 'v2' && u.data.status === 'UNDER_MAINTENANCE'), 'broken new car goes to maintenance');
    assert.ok(!h.vehicleUpdates.some((u: any) => u.where.id === 'v1'), 'old returning car is not freed');
  });

  await test('reassign(): retries an orphan swap (old leg RETURNING, no new leg opened)', async () => {
    const h = buildSwapMock();
    // Simulate a failed/partial swap: the old leg turned RETURNING but the
    // assignment still points at the old car/driver and no new leg exists.
    h.legs.leg1.status = 'RETURNING';
    h.a.activeLegId = 'leg1';
    h.a.departedAt = null;
    h.a.startOdoKm = 1000;
    h.trip.status = 'STARTED';

    await h.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Retry swap after error' }, ACTOR);
    assert.strictEqual(h.legs.leg1.status, 'RETURNING', 'old leg stays RETURNING');
    assert.ok(h.legs.leg2, 'missing new leg is opened on retry');
    assert.strictEqual(h.legs.leg2.status, 'ASSIGNED');
    assert.strictEqual(h.legs.leg2.changeFromLegId, 'leg1');
    assert.strictEqual(h.legs.leg2.vehicleId, 'v2');
    assert.strictEqual(h.legs.leg2.driverId, 'd2');
    assert.strictEqual(h.a.vehicleId, 'v2');
    assert.strictEqual(h.a.driverId, 'd2');
    assert.strictEqual(h.a.activeLegId, 'leg2');
    assert.strictEqual(h.a.startOdoKm, null);
    assert.strictEqual(h.trip.status, 'NOT_STARTED');

    const partial = buildSwapMock();
    partial.legs.leg1.status = 'RETURNING';
    partial.a.activeLegId = 'leg1';
    let err: any = null;
    try { await partial.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Retry' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /without a new leg/i.test(err.message), err?.message);
  });

  await test('ferry startForDriver(): driver returning an old leg inside the transaction is refused', async () => {
    let created = 0;
    const prisma: any = {
      driver: { findUnique: async () => ({ id: 'd1', name: 'U Aung Kyaw', status: 'AVAILABLE', telegramChatId: '123' }) },
      vehicle: { findUnique: async () => ({ id: 'v9', vehicleNo: 'V9', brandModel: 'Probox', status: 'AVAILABLE' }) },
      ferryTrip: { findFirst: async () => null },
      carAssignment: { findFirst: async () => null },
      // Pre-check sees no returning leg; the transaction check below does.
      carTripLeg: { findFirst: async () => null },
      $transaction: async (fn: any) => fn({
        carAssignment: { findFirst: async () => null },
        carTripLeg: {
          findFirst: async (args: any) => {
            if (args?.where?.driverId === 'd1' && args.where.status === 'RETURNING') {
              return { id: 'leg1', status: 'RETURNING', driverBackAtOfficeAt: null };
            }
            return null;
          },
        },
        ferryTrip: { create: async () => { created++; return { id: 'f1' }; } },
        vehicle: { update: async () => ({}) },
        driver: { update: async () => ({}) },
      }),
    };
    const svc: any = new FerryService(
      prisma, { log: async () => undefined } as any, {} as any,
    );
    let err: any = null;
    try { await svc.startForDriver('d1', 'v9', { userId: 'u9', username: 'admin' }); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /old car back to the office/i.test(err.message), err?.message);
    assert.strictEqual(created, 0, 'no ferry trip row is created while the driver is returning');
  });

  await test('findDriverClash: an old driver with a RETURNING leg blocks another trip', async () => {
    const at = new Date('2026-12-28T03:00:00Z');
    const prisma: any = {
      carRequest: { findFirst: async () => null },
      carTripLeg: {
        findFirst: async (args: any) => {
          assert.strictEqual(args.where.status, 'RETURNING');
          return { status: 'RETURNING', driverBackAtOfficeAt: null, departedAt: at, assignedAt: at, request: { docNumber: 'CAR-202612-0300' } };
        },
      },
    };
    const hit = await findDriverClash(prisma, 'd1', { start: new Date(), end: new Date() });
    assert.ok(hit && hit.request.docNumber === 'CAR-202612-0300');
    assert.strictEqual(hit.startDate, at);

    prisma.carTripLeg.findFirst = async () => ({ status: 'COMPLETED', driverBackAtOfficeAt: new Date(), request: { docNumber: 'OLD' } });
    assert.strictEqual(await findDriverClash(prisma, 'd1', { start: new Date(), end: new Date() }), null);
  });

  await test('driverLiveAssignment: a driver returning an old leg is still busy', async () => {
    const prisma: any = {
      carAssignment: { findMany: async () => [] },
      carTripLeg: {
        findFirst: async () => ({ id: 'leg1', status: 'RETURNING', driverBackAtOfficeAt: null, request: { docNumber: 'CAR-202612-0300' } }),
      },
    };
    const live = await driverLiveAssignment(prisma, 'd1');
    assert.ok(live && live.request.docNumber === 'CAR-202612-0300');
    prisma.carTripLeg.findFirst = async () => ({ id: 'leg1', status: 'LEGACY_ROW' });
    assert.strictEqual(await driverLiveAssignment(prisma, 'd1'), null);
  });

  await test('freeVehicleAndDriver: a returning old leg keeps its car and driver held', async () => {
    const calls: any[] = [];
    const prisma: any = {
      carAssignment: {
        findUnique: async () => ({ vehicleId: 'v2', driverId: 'd2', estimatedReturnAt: null, carRequest: { sharedTripId: null } }),
        findMany: async () => [],
      },
      carTripLeg: {
        findMany: async () => [{ vehicleId: 'v2', driverId: null }],
      },
      vehicle: { update: async (args: any) => { calls.push(['vehicle', args]); return {}; } },
      driver: { update: async (args: any) => { calls.push(['driver', args]); return {}; } },
    };
    await freeVehicleAndDriver(prisma, 'a1');
    assert.ok(!calls.some((c) => c[0] === 'vehicle' && c[1].where.id === 'v2'), 'vehicle held by RETURNING leg');
    assert.ok(calls.some((c) => c[0] === 'driver' && c[1].where.id === 'd2'), 'driver not held is freed');

    calls.length = 0;
    prisma.carTripLeg.findMany = async () => [];
    await freeVehicleAndDriver(prisma, 'a1');
    assert.ok(calls.some((c) => c[0] === 'vehicle' && c[1].data.status === 'AVAILABLE'), 'no returning leg → freed');
  });

  await test('janitor renormalizeVehicleStatuses: a car with a RETURNING leg stays IN_USE', async () => {
    const updates: any[] = [];
    const prisma: any = {
      vehicle: {
        findMany: async () => [{ id: 'v1', vehicleNo: 'V1', carRequests: [], assignments: [] }],
        update: async (args: any) => { updates.push(args); return {}; },
      },
      auditLog: { create: async () => ({}) },
      carTripLeg: {
        findFirst: async () => ({ id: 'leg1', status: 'RETURNING', driverBackAtOfficeAt: null }),
      },
      ferryTrip: { findFirst: async () => null },
    };
    await renormalizeVehicleStatuses(prisma);
    assert.strictEqual(updates.length, 0, 'not freed while old leg is returning');

    prisma.carTripLeg.findFirst = async () => null;
    await renormalizeVehicleStatuses(prisma);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].data.status, 'AVAILABLE');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('FAILURES:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
