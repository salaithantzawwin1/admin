/**
 * Plan §15 Phase 4–5 start (Q7/Q9/Q12) — shared-split confirm, INCOMPLETE close,
 * requester-cancel-after-depart guard and next-trip impact preview.
 */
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

process.env.CAR_LEG_MODEL = '1';

const { CarsService } = require('../src/cars/cars.service');
const { CarsController } = require('../src/cars/cars.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { TelegramService } = require('../src/telegram/telegram.service');
const {
  bindTelegramApi, callbackUpdate, dispatchUpdate, messageUpdate, photoUpdate, withTelegramConfig,
} = require('./telegram-harness');

const ACTOR = { userId: 'u9', username: 'admin' };

function buildHandoverMock(
  kind: 'C3' | 'C4',
  opts: { sharedTripId?: string; partnerRequestId?: string; partnerDoc?: string } = {},
) {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const tgCalls: any[] = [];
  const notified: any[] = [];
  const notifiedMany: any[] = [];
  const requestUpdates: any[] = [];
  const t0 = new Date('2026-12-28T02:00:00Z');
  const departedAt = new Date('2026-12-28T02:30:00Z');
  const drivers: any = {
    d1: { id: 'd1', name: 'Old Driver', telegramChatId: '1111', status: 'ON_TRIP' },
    d2: { id: 'd2', name: 'New Driver', telegramChatId: '2222', employee: { user: { id: 'u5' } }, status: 'AVAILABLE' },
  };
  const vehicles: any = {
    v1: { id: 'v1', vehicleNo: 'V1', brandModel: 'Probox', status: 'IN_USE' },
    v2: { id: 'v2', vehicleNo: 'V2', brandModel: 'Starex', status: 'AVAILABLE' },
  };
  const trip: any = {
    id: 't1', assignmentId: 'a1', legId: 'leg1', requestId: 'r1',
    status: kind === 'C4' ? 'STARTED' : 'NOT_STARTED', startMileage: 1000, endMileage: null,
  };
  const legs: any = {
    leg1: {
      id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1,
      status: kind === 'C4' ? 'DEPARTED' : 'READY',
      vehicleId: 'v1', driverId: 'd1', releasedAt: null,
      driverNotedAt: t0, driverArrivedAt: t0, departedAt: kind === 'C4' ? departedAt : null,
      startOdoKm: 1000, startOdoPhoto: 'start.jpg', startOdoAt: t0,
      endOdoKm: null, endOdoPhoto: null, endOdoAt: null, driverBackAtOfficeAt: null,
      telegramMessageId: '100', handoverFromLegId: null, takeoverAt: null,
      handoverOdoKm: null, handoverOdoPhoto: null, handoverOdoAt: null, handoverConfirmedAt: null,
    },
  };
  const a: any = {
    id: 'a1', requestId: 'r1', carRequestId: 'cr1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    assignedById: 'u9', assignedAt: t0, driverNotedAt: t0, driverArrivedAt: t0,
    departedAt: kind === 'C4' ? departedAt : null, driverBackAtOfficeAt: null,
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
    id: 'cr1', requestId: 'r1', sharedTripId: opts.sharedTripId ?? null, driverRequired: true,
    startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z'),
    destination: 'Site', pickupLocation: 'Office',
  };
  const requestDoc = () => ({
    id: 'r1', docNumber: 'CAR-202612-0200', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
    carRequest: {
      ...cr, vehicleId: a.vehicleId, driverId: a.driverId,
      vehicle: vehicles[a.vehicleId], assignment: overlay(),
    },
  });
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
      findMany: async (args: any) => {
        if (args?.where?.sharedTripId && opts.sharedTripId) return [{ requestId: opts.partnerRequestId ?? 'rA' }];
        return [];
      },
      count: async () => 0,
      update: async (args: any) => { requestUpdates.push(args); Object.assign(cr, args?.data ?? {}); return {}; },
    },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}) },
    ferryTrip: { findFirst: async () => null },
    carTrip: {
      update: async (args: any) => {
        if (args?.where?.id === 't1' || args?.where?.assignmentId === 'a1') Object.assign(trip, args?.data ?? {});
        return trip;
      },
    },
    carTripLeg: {
      findUnique: async (args: any) => legs[args.where.id] ?? null,
      findFirst: async () => ({ seq }),
      updateMany: async (args: any) => {
        const leg = legs[args.where.id];
        if (!leg) return { count: 0 };
        for (const [k, v] of Object.entries(args.where)) {
          if (k === 'id') continue;
          if ((leg[k] ?? null) !== (v ?? null)) return { count: 0 };
        }
        Object.assign(leg, args.data ?? {});
        return { count: 1 };
      },
      update: async (args: any) => {
        const leg = legs[args.where.id];
        if (!leg) return null;
        Object.assign(leg, args.data ?? {});
        return leg;
      },
      create: async (args: any) => {
        seq++;
        const id = `leg${seq}`;
        const leg = { id, seq, ...args.data };
        legs[id] = leg;
        return leg;
      },
    },
    carExpense: { updateMany: async () => ({ count: 0 }) },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: `log${changeLogs.length}` }; } },
  };
  const enhanceLeg = (leg: any, include: any) => {
    if (!leg) return null;
    if (!include) return leg;
    return {
      ...leg,
      driver: drivers[leg.driverId] ?? drivers[a.driverId] ?? null,
      vehicle: vehicles[leg.vehicleId] ?? vehicles[a.vehicleId] ?? null,
      assignment: overlay(),
      request: { id: 'r1', docNumber: 'CAR-202612-0200', status: 'IN_PROGRESS' },
      handoverFrom: leg.handoverFromLegId ? legs[leg.handoverFromLegId] ?? null : null,
    };
  };
  const prisma: any = {
    requestDocument: { findUnique: async () => requestDoc(), update: async () => ({}) },
    vehicle: { findUnique: async (args: any) => vehicles[args.where.id] ?? null },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async (args: any) => drivers[args.where.id] ?? null },
    carRequest: {
      findFirst: async () => null,
      findMany: async (args: any) => {
        if (args?.where?.sharedTripId && opts.sharedTripId) {
          return [{ requestId: opts.partnerRequestId ?? 'rA', request: { docNumber: opts.partnerDoc ?? 'CAR-202612-0199' } }];
        }
        return [];
      },
      count: async () => 0,
    },
    carAssignment: { findUnique: async () => overlay(), findMany: async () => [] },
    carTripLeg: {
      findUnique: async (args: any) => enhanceLeg(legs[args.where.id] ?? null, args.include),
      updateMany: async (args: any) => tx.carTripLeg.updateMany(args),
      update: async (args: any) => tx.carTripLeg.update(args),
    },
    ferryTrip: { findFirst: async () => null },
    $transaction: async (fn: any) => fn(tx),
  };
  const telegram: any = {
    sendAssignment: async (id: string, edit?: boolean) => { tgCalls.push(['sendAssignment', id, edit]); },
    repaintDriverCards: async () => {},
    notifyDriverOfReassign: async (...args: any[]) => { tgCalls.push(['notifyDriverOfReassign', ...args]); },
    forgetOdometer: () => {},
    mirrorToUser: async () => ({}),
    sendHandoverRequest: async (id: string) => { tgCalls.push(['sendHandoverRequest', id]); },
    retireDriverCard: async (driverId: string, messageId: any) => { tgCalls.push(['retireDriverCard', driverId, messageId]); },
    onHandoverCompleted: async (id: string, oldLegId?: string | null) => { tgCalls.push(['onHandoverCompleted', id, oldLegId]); },
  };
  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => ['u2', 'u9'] } as any, {} as any,
    { notify: async (n: any) => { notified.push(n); return n; }, notifyMany: async (userIds: string[], n: any) => { notifiedMany.push({ userIds, ...n }); }, findMany: async () => [] } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    telegram, {} as any, { publish: () => undefined } as any,
  );
  svc.driverClash = async () => null;
  svc.push = () => undefined;
  svc.odoCapture = { storePhoto: async () => ({ stored: 'handover.jpg', replaced: null }) };
  return { svc, prisma, requestDoc, audits, changeLogs, tgCalls, notified, notifiedMany, requestUpdates, a, legs, trip, drivers, vehicles };
}

function buildSharedReassignMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const requestUpdates: any[] = [];
  const legUpdates: any[] = [];
  const oldLeg = {
    id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1, status: 'NOTED',
    vehicleId: 'v1', driverId: 'd1', releasedAt: null, driverNotedAt: null,
  };
  const row: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    trip: null, driver: { name: 'Old Driver' }, vehicle: { vehicleNo: 'V1' },
    driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
    estimatedReturnAt: null, telegramMessageId: null,
    startOdoKm: null, startOdoPhoto: null, startOdoAt: null,
    endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
    activeLeg: oldLeg,
  };
  const updated: any = { ...row, vehicleId: 'v2', driverId: 'd2' };

  const tx: any = {
    $queryRawUnsafe: async () => [{ ok: 1 }],
    carAssignment: {
      findMany: async () => [],
      findUnique: async () => ({ ...updated, activeLeg: oldLeg }),
      update: async (args: any) => {
        if (args?.data?.activeLegId) updated.activeLegId = args.data.activeLegId;
        else Object.assign(updated, args?.data ?? {});
        return { ...updated, activeLeg: oldLeg };
      },
    },
    carRequest: {
      findMany: async () => [{ requestId: 'r2' }, { requestId: 'r3' }],
      count: async () => 0,
      update: async (args: any) => { requestUpdates.push(args); return {}; },
    },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}) },
    ferryTrip: { findFirst: async () => null },
    carTripLeg: {
      findFirst: async () => ({ seq: 1 }),
      update: async (args: any) => { legUpdates.push(args); return { ...oldLeg, status: 'RELEASED' }; },
      create: async (args: any) => ({ id: 'leg2', seq: 2, ...args.data }),
    },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: 'log1' }; } },
    carTrip: { update: async () => ({}) },
    carExpense: { updateMany: async () => ({ count: 0 }) },
  };

  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0200', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', requestId: 'r1', sharedTripId: 'g1',
          startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z'),
          destination: 'Site', pickupLocation: 'Office',
          vehicle: { vehicleNo: 'V1', brandModel: 'Probox' },
          assignment: row,
        },
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: 'V2', brandModel: 'Starex', status: 'AVAILABLE' }) },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'New Driver', employee: null, update: async () => ({}) }) },
    carRequest: {
      findFirst: async () => null,
      findMany: async () => [
        { requestId: 'r2', request: { docNumber: 'CAR-202612-0201' } },
        { requestId: 'r3', request: { docNumber: 'CAR-202612-0202' } },
      ],
    },
    carAssignment: { findUnique: async () => row, findMany: async () => [] },
    ferryTrip: { findFirst: async () => null },
    $transaction: async (fn: any) => fn(tx),
  };

  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => [] } as any, {} as any,
    { notify: async () => {}, notifyMany: async () => {}, findMany: async () => [] } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    {
      sendAssignment: async () => {}, repaintDriverCards: async () => {},
      notifyDriverOfReassign: async () => {}, forgetOdometer: () => {}, mirrorToUser: async () => ({}),
    } as any,
    {} as any, { publish: () => undefined } as any,
  );
  return { svc, audits, changeLogs, requestUpdates, legUpdates };
}

function buildMarkIncompleteMock() {
  const audits: any[] = [];
  const updates: any = { carRequest: [], requestDocument: [], carAssignment: [], carTrip: [], vehicle: [], driver: [] };
  const tx: any = {
    carRequest: {
      count: async () => 0,
      update: async (args: any) => { updates.carRequest.push(args); return {}; },
      findMany: async () => [],
    },
    vehicle: { update: async (args: any) => { updates.vehicle.push(args); return {}; } },
    driver: { update: async (args: any) => { updates.driver.push(args); return {}; } },
    carTrip: { update: async (args: any) => { updates.carTrip.push(args); return {}; } },
    carAssignment: { update: async (args: any) => { updates.carAssignment.push(args); return {}; } },
    requestDocument: { update: async (args: any) => { updates.requestDocument.push(args); return {}; } },
    ferryTrip: { findFirst: async () => null },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0200', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', vehicleId: 'v1', driverId: 'd1', sharedTripId: null,
          assignment: { id: 'a1', releasedAt: null, trip: { status: 'STARTED' } },
        },
      }),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  const svc: any = new CarsService(
    prisma, { usersForPermission: async () => [] } as any, {} as any, { notify: async () => {} } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any, {} as any, {} as any, { publish: () => undefined } as any,
  );
  return { svc, audits, updates };
}

function buildImpactMock() {
  const clashCalls: any[] = [];
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0200', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', requestId: 'r1', sharedTripId: 'g1',
          startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z'),
          vehicleId: 'v1', driverId: 'd1',
          vehicle: { vehicleNo: 'V1' }, driver: { name: 'Driver One' },
          assignment: { id: 'a1', releasedAt: null, trip: null },
        },
      }),
    },
    carRequest: {
      findMany: async (args: any) => {
        if (args?.where?.sharedTripId) return [{ requestId: 'r2', request: { docNumber: 'CAR-202612-0201' } }];
        if (args?.where?.OR) return [
          {
            requestId: 'r2', destination: 'Site A', vehicleId: 'v1', driverId: 'd1',
            startDate: new Date('2026-12-28T09:00:00Z'), endDate: new Date('2026-12-28T12:00:00Z'),
            request: { docNumber: 'CAR-202612-0201' }, vehicle: { vehicleNo: 'V1' }, driver: { name: 'Driver One' },
          },
          {
            requestId: 'r3', destination: 'Site B', vehicleId: 'v2', driverId: 'd1',
            startDate: new Date('2026-12-29T02:00:00Z'), endDate: new Date('2026-12-29T05:00:00Z'),
            request: { docNumber: 'CAR-202612-0202' }, vehicle: { vehicleNo: 'V2' }, driver: { name: 'Driver One' },
          },
        ];
        return [];
      },
    },
  };
  const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
  svc.driverClash = async (driverId: string, window: any, opts: any) => {
    clashCalls.push({ driverId, window, opts });
    return { request: { docNumber: 'CAR-202612-0201' }, startDate: new Date('2026-12-28T07:00:00Z'), endDate: new Date('2026-12-28T10:00:00Z') };
  };
  return { svc, clashCalls };
}

(async () => {
  await test('reassign(): shared group split is refused without Admin confirm', async () => {
    const { svc } = buildSharedReassignMock();
    let err: any = null;
    try {
      await svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Replacement driver' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err, 'split must be refused without confirm');
    assert.strictEqual(err.status, 409);
    assert.ok(err.message.includes('CAR-202612-0201') && /shared-group split/i.test(err.message), err.message);
  });

  await test('reassign(): confirmSharedSplit moves only the selected request to a new leg; others stay', async () => {
    const { svc, audits, changeLogs, requestUpdates, legUpdates } = buildSharedReassignMock();
    await svc.reassign('r1', {
      vehicleId: 'v2', driverId: 'd2', reason: 'Shared group split — new car', confirmSharedSplit: true,
    }, ACTOR);
    assert.strictEqual(requestUpdates.length, 1, 'only the selected request row is updated');
    assert.strictEqual(requestUpdates[0].where.requestId, 'r1');
    assert.strictEqual(requestUpdates[0].data.sharedTripId, null);
    assert.strictEqual(requestUpdates.some((u) => u.where.requestId === 'r2' || u.where.requestId === 'r3'), false, 'other shared members are not moved');
    assert.strictEqual(legUpdates.some((u) => u.where.id === 'leg1'), true, 'old selected leg is closed');
    assert.strictEqual(changeLogs.length, 1);
    assert.strictEqual(changeLogs[0].legId, 'leg2');
    assert.strictEqual(changeLogs[0].reason, 'Shared group split — new car');
    const audit = audits.find((a) => a.action === 'CAR_REASSIGNED');
    assert.strictEqual(audit?.newValue?.sharedSplit, true);
  });

  await test('adminCancelApproved(): requester cannot cancel after departure (even after Back at Office)', async () => {
    let txCalls = 0;
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-202612-0200', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            sharedTripId: null, vehicleId: 'v1', driverId: 'd1',
            assignment: {
              id: 'a1', releasedAt: null, departedAt: new Date('2026-12-28T03:00:00Z'),
              driverBackAtOfficeAt: new Date('2026-12-28T06:00:00Z'), trip: null,
            },
          },
        }),
      },
      $transaction: async () => { txCalls++; },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
    let err: any = null;
    try { await svc.adminCancelApproved('r1', 'No longer needed', { userId: 'u1', username: 'requester' }, 'requester'); } catch (e) { err = e; }
    assert.ok(err && err.status === 400, 'must reject requester cancel after departure');
    assert.ok(/after departure/i.test(err.message), err.message);
    assert.strictEqual(txCalls, 0, 'nothing is written');
  });

  await test('markIncomplete(): reason is required and non-Admin route is guarded by cars.assign', async () => {
    let reads = 0;
    const prisma: any = { requestDocument: { findUnique: async () => { reads++; return null; } } };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
    let err: any = null;
    try { await svc.markIncomplete('r1', '   ', ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /reason is required/i.test(err.message));
    assert.strictEqual(reads, 0);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.markIncomplete), [PERMISSIONS.CARS_ASSIGN]);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.changeImpact), [PERMISSIONS.CARS_ASSIGN]);
  });

  await test('markIncomplete(): Admin close releases car/driver, cancels started trip and marks request INCOMPLETE', async () => {
    process.env.CAR_LEG_MODEL = '0';
    const { svc, audits, updates } = buildMarkIncompleteMock();
    let res: any;
    try {
      res = await svc.markIncomplete('r1', '  No replacement car available  ', ACTOR);
    } finally {
      process.env.CAR_LEG_MODEL = '1';
    }
    assert.deepStrictEqual(res, { success: true, status: 'INCOMPLETE' });
    assert.strictEqual(updates.requestDocument.length, 1);
    assert.strictEqual(updates.requestDocument[0].where.id, 'r1');
    assert.strictEqual(updates.requestDocument[0].data.status, 'INCOMPLETE');
    assert.strictEqual(updates.carRequest[0].data.status, 'INCOMPLETE');
    assert.strictEqual(updates.carRequest[0].data.vehicleId, null);
    assert.strictEqual(updates.carRequest[0].data.driverId, null);
    assert.strictEqual(updates.carAssignment[0].where.id, 'a1');
    assert.ok(updates.carAssignment[0].data.releasedAt instanceof Date);
    assert.strictEqual(updates.carTrip[0].data.status, 'CANCELLED');
    assert.strictEqual(updates.vehicle[0].data.status, 'AVAILABLE');
    assert.strictEqual(updates.driver[0].data.status, 'AVAILABLE');
    const audit = audits.find((a) => a.action === 'CAR_REQUEST_INCOMPLETE');
    assert.ok(audit);
    assert.strictEqual(audit.newValue.reason, 'No replacement car available');
    assert.strictEqual(audit.newValue.status, 'INCOMPLETE');
  });

  await test('changeImpact(): lists affected trips/driver clash/shared members read-only, no auto reassign', async () => {
    const { svc, clashCalls } = buildImpactMock();
    const impact = await svc.changeImpact('r1', { vehicleId: 'v2', driverId: 'd1' });
    assert.strictEqual(impact.docNumber, 'CAR-202612-0200');
    assert.strictEqual(impact.vehicleId, 'v2');
    assert.strictEqual(impact.driverId, 'd1');
    assert.deepStrictEqual(impact.sharedWith, [{ requestId: 'r2', docNumber: 'CAR-202612-0201' }]);
    assert.strictEqual(impact.affectedTrips.length, 2);
    const t2 = impact.affectedTrips.find((t: any) => t.docNumber === 'CAR-202612-0201');
    const t3 = impact.affectedTrips.find((t: any) => t.docNumber === 'CAR-202612-0202');
    assert.strictEqual(t2.driverName, 'Driver One');
    assert.strictEqual(t2.vehicleNo, 'V1');
    assert.deepStrictEqual(t2.affects, ['driver']);
    assert.deepStrictEqual(t3.affects.sort(), ['driver', 'vehicle']);
    assert.ok(t2.startDate instanceof Date && t2.endDate instanceof Date);
    assert.strictEqual(impact.driverConflict.docNumber, 'CAR-202612-0201');
    assert.strictEqual(clashCalls.length, 1);
    assert.strictEqual(clashCalls[0].driverId, 'd1');
    assert.strictEqual(clashCalls[0].opts.excludeRequestId, 'r1');
    assert.strictEqual(clashCalls[0].opts.sharedTripId, 'g1');
  });

  await test('controller forwards confirmSharedSplit, change-impact query and incomplete reason', async () => {
    const calls: any[] = [];
    const fakeThis = {
      cars: {
        reassign: async (...a: any[]) => { calls.push(['reassign', ...a]); return {}; },
        changeImpact: async (...a: any[]) => { calls.push(['impact', ...a]); return {}; },
        markIncomplete: async (...a: any[]) => { calls.push(['incomplete', ...a]); return {}; },
      },
      actor: () => ACTOR,
    };
    await CarsController.prototype.reassign.call(fakeThis, {}, 'r1', { vehicleId: 'v2', driverId: 'd2', reason: 'x', confirmSharedSplit: true });
    await CarsController.prototype.changeImpact.call(fakeThis, 'r1', 'v2', 'd1');
    await CarsController.prototype.markIncomplete.call(fakeThis, {}, 'r1', { reason: 'no replacement' });
    assert.deepStrictEqual(calls[0][2], { vehicleId: 'v2', driverId: 'd2', reason: 'x', confirmSharedSplit: true });
    assert.deepStrictEqual(calls[1].slice(0, 3), ['impact', 'r1', { vehicleId: 'v2', driverId: 'd1' }]);
    assert.deepStrictEqual(calls[2].slice(0, 3), ['incomplete', 'r1', 'no replacement']);
  });

  await test('CarPanel wires shared-split notice, affected-trips preview and INCOMPLETE action', async () => {
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const src = fs.readFileSync(path.join(feBase, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(src.includes('/change-impact?') && src.includes('Affected trips:') && src.includes('no automatic reassignment'), 'impact preview wired');
    assert.ok(src.includes('Shared group split:') && src.includes('confirmSharedSplit: true'), 'shared-split confirm wired');
    assert.ok(src.includes('Mark INCOMPLETE') && src.includes('/incomplete') && src.includes('INCOMPLETE'), 'INCOMPLETE action/label wired');
  });

  await test('C3 reassign(): same vehicle + new driver serves a Take Over card; Take Over keeps start odometer', async () => {
    const h = buildHandoverMock('C3');
    h.drivers.d1.employee = { user: { id: 'u-old' } };
    const res = await h.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Driver change before departure' }, ACTOR);
    assert.strictEqual(res.driverId, 'd2');
    assert.strictEqual(h.a.vehicleId, 'v1');
    assert.notStrictEqual(h.a.activeLegId, 'leg1');
    const newLeg = h.legs[h.a.activeLegId];
    assert.strictEqual(newLeg.status, 'READY', 'new leg stays READY until Take Over');
    assert.strictEqual(newLeg.handoverFromLegId, 'leg1');
    assert.strictEqual(newLeg.takeoverAt, null);
    assert.strictEqual(newLeg.startOdoKm, 1000, 'start odometer is kept');
    assert.strictEqual(h.legs.leg1.status, 'RELEASED', 'old ready leg is released');
    assert.strictEqual(h.trip.status, 'NOT_STARTED', 'C3 does not enter WAITING_HANDOVER');
    assert.ok(h.a.driverArrivedAt, 'Ready stamp is kept for the new driver');
    assert.strictEqual(h.a.departedAt, null);
    assert.ok(h.tgCalls.some((c) => c[0] === 'retireDriverCard' && c[1] === 'd1' && c[2] === '100'), 'old card keyboard retired');
    assert.ok(h.tgCalls.some((c) => c[0] === 'sendAssignment'));
    assert.strictEqual(h.tgCalls.some((c) => c[0] === 'sendHandoverRequest'), false);
    const audit = h.audits.find((x) => x.action === 'CAR_REASSIGNED');
    assert.strictEqual(audit?.newValue?.handover, 'TAKEOVER');
    const odoNote = h.notified.find((n: any) => n.type === 'CAR_ODO_SUPERSEDED');
    assert.ok(odoNote && odoNote.userId === 'u-old', 'superseded start odometer notifies the old driver account');
    assert.strictEqual(h.notified.filter((n: any) => n.type === 'CAR_ODO_SUPERSEDED').length, 1, 'no duplicate superseded notice');
    assert.strictEqual(h.notifiedMany.length, 0, 'Take Over is not a waiting-handover notice');

    const taken = await h.svc.takeOver(h.a.activeLegId, { username: 'New Driver' });
    assert.strictEqual(taken.completed, true);
    assert.strictEqual(taken.status, 'READY');
    assert.ok(h.legs[h.a.activeLegId].takeoverAt instanceof Date, 'takeover timestamp stored');
    assert.strictEqual(h.legs[h.a.activeLegId].startOdoKm, 1000);
    assert.ok(h.audits.some((x) => x.action === 'DRIVER_TOOK_OVER'));
    assert.ok(h.tgCalls.some((c) => c[0] === 'onHandoverCompleted' && c[1] === 'a1' && c[2] === undefined));
  });

  await test('live-joined B with STARTED car_trips mirror: same-car new-driver split needs confirmSharedSplit and succeeds with it', async () => {
    const h = buildHandoverMock('C4', { sharedTripId: 'g-live', partnerRequestId: 'rA', partnerDoc: 'CAR-202612-0199' });
    let err: any = null;
    try {
      await h.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Split live shared ride' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err && err.status === 409, 'shared split without confirm is refused');
    assert.ok(/CAR-202612-0199/.test(err.message) && /shared-group split/i.test(err.message), err.message);
    assert.strictEqual(h.trip.status, 'STARTED', 'refused split leaves the trip mirror untouched');
    assert.strictEqual(h.a.driverId, 'd1', 'refused split leaves the driver untouched');

    const res = await h.svc.reassign('r1', {
      vehicleId: 'v1', driverId: 'd2', reason: 'Split live shared ride', confirmSharedSplit: true,
    }, ACTOR);
    assert.ok(res && res.id === 'a1', 'reassign returns the updated assignment');
    assert.strictEqual(h.a.driverId, 'd2', 'selected B moved to the new driver on the same car');
    assert.strictEqual(h.a.vehicleId, 'v1', 'same car kept');
    assert.strictEqual(h.trip.id, 't1', 'existing STARTED trip mirror used (no missing-trip 400)');
    assert.strictEqual(h.trip.status, 'WAITING_HANDOVER', 'trip waits for the driver handover');
    const newLeg = h.legs[h.a.activeLegId];
    assert.strictEqual(newLeg.status, 'WAITING_HANDOVER');
    assert.strictEqual(newLeg.handoverFromLegId, 'leg1', 'new leg points at the old departed leg');
    assert.strictEqual(h.legs.leg1.status, 'DEPARTED', 'old leg stays DEPARTED');
    assert.ok(h.requestUpdates.some((u: any) => u.where.requestId === 'r1' && u.data.sharedTripId === null), 'selected B clears its shared group');
    assert.ok(h.requestUpdates.some((u: any) => u.where.requestId === 'rA' && u.data.sharedTripId === null), 'solo survivor A is pruned to solo');
    const audit = h.audits.find((x: any) => x.action === 'CAR_REASSIGNED');
    assert.strictEqual(audit?.newValue?.sharedSplit, true, 'audit records the shared split');
    assert.strictEqual(audit?.newValue?.handover, 'WAITING_HANDOVER');
  });

  await test('C4 reassign(): departed trip waits handover, old leg stays DEPARTED; Take Over + Hand Over closes the handover', async () => {
    const h = buildHandoverMock('C4');
    const oldDepart = h.a.departedAt;
    await h.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Driver handover on the road' }, ACTOR);
    assert.strictEqual(h.trip.status, 'WAITING_HANDOVER');
    assert.strictEqual(h.legs.leg1.status, 'DEPARTED', 'old leg is kept DEPARTED');
    const newId = h.a.activeLegId;
    const newLeg = h.legs[newId];
    assert.strictEqual(newLeg.status, 'WAITING_HANDOVER');
    assert.strictEqual(newLeg.handoverFromLegId, 'leg1');
    assert.strictEqual(newLeg.takeoverAt, null);
    assert.strictEqual(newLeg.startOdoKm, 1000);
    assert.strictEqual(h.a.startOdoKm, 1000, 'start odometer kept');
    assert.strictEqual(h.a.driverNotedAt, null, 'new driver starts from Take Over');
    assert.strictEqual(h.a.driverArrivedAt, null);
    assert.strictEqual(h.a.departedAt, oldDepart);
    assert.ok(h.tgCalls.some((c) => c[0] === 'sendHandoverRequest' && c[1] === 'leg1'), 'old driver gets Hand Over card');
    assert.strictEqual(h.tgCalls.some((c) => c[0] === 'retireDriverCard'), false);
    assert.strictEqual(h.audits.find((x) => x.action === 'CAR_REASSIGNED')?.newValue?.handover, 'WAITING_HANDOVER');
    const waitNote = h.notifiedMany.find((n: any) => n.type === 'CAR_WAITING_HANDOVER');
    assert.ok(waitNote, 'other admins get the waiting-handover bell');
    assert.deepStrictEqual(waitNote.userIds, ['u2'], 'actor and requester excluded');
    assert.ok(/CAR-202612-0200/.test(waitNote.title) && /V1/.test(waitNote.body) && /Old Driver/.test(waitNote.body) && /New Driver/.test(waitNote.body), 'waiting-handover text uses doc, vehicle and both drivers');
    assert.ok(!h.notified.some((n: any) => n.type === 'CAR_WAITING_HANDOVER'), 'no duplicate waiting-handover bell to requester');
    assert.ok(!h.notified.some((n: any) => n.type === 'CAR_ODO_SUPERSEDED'), 'DEPARTED leg kept for handover is not superseded');

    // New driver Take Over with handover odometer BEFORE the old driver taps Hand Over.
    const first = await h.svc.takeOver(newId, { username: 'New Driver' }, { km: 1100, photo: { buffer: Buffer.from('x'), size: 1 } });
    assert.strictEqual(first.completed, false, 'waits for previous driver Hand Over');
    assert.strictEqual(h.legs[newId].handoverOdoKm, 1100);
    assert.strictEqual(h.legs[newId].handoverOdoPhoto, 'handover.jpg');
    assert.ok(h.legs[newId].handoverOdoAt instanceof Date);
    assert.ok(h.legs[newId].takeoverAt instanceof Date);
    assert.strictEqual(h.trip.status, 'WAITING_HANDOVER');
    assert.strictEqual(h.legs[newId].status, 'WAITING_HANDOVER');
    assert.ok(h.audits.some((x) => x.action === 'CAR_HANDOVER_ODOMETER_RECORDED' && x.newValue.completed === false));
    assert.strictEqual(h.tgCalls.some((c) => c[0] === 'onHandoverCompleted'), false);

    // Previous driver taps Hand Over -> handover completes.
    const done = await h.svc.acknowledgeHandover('leg1', { username: 'Old Driver' });
    assert.strictEqual(done.completed, true);
    const handoverAt = h.legs[newId].handoverOdoAt;
    assert.ok(h.legs.leg1.handoverConfirmedAt instanceof Date);
    assert.strictEqual(h.legs.leg1.status, 'COMPLETED');
    assert.strictEqual(h.legs.leg1.endOdoKm, 1100);
    assert.strictEqual(h.legs.leg1.endOdoPhoto, 'handover.jpg');
    assert.strictEqual(h.legs.leg1.endOdoAt, handoverAt);
    assert.strictEqual(h.legs[newId].status, 'DEPARTED');
    assert.strictEqual(h.legs[newId].startOdoKm, 1100);
    assert.strictEqual(h.legs[newId].startOdoPhoto, 'handover.jpg');
    assert.strictEqual(h.legs[newId].startOdoAt, handoverAt);
    assert.strictEqual(h.legs[newId].departedAt, handoverAt);
    assert.strictEqual(h.a.startOdoKm, 1100);
    assert.strictEqual(h.a.departedAt, handoverAt);
    assert.ok(h.a.driverNotedAt && h.a.driverArrivedAt, 'new driver stamps set from handover');
    assert.strictEqual(h.trip.status, 'STARTED');
    assert.strictEqual(h.trip.legId, newId);
    assert.strictEqual(h.trip.startMileage, 1100);
    assert.ok(h.audits.some((x) => x.action === 'DRIVER_HANDED_OVER'));
    assert.ok(h.audits.some((x) => x.action === 'CAR_HANDOVER_COMPLETED' && x.newValue.handoverOdoKm === 1100));
    assert.ok(h.tgCalls.some((c) => c[0] === 'onHandoverCompleted' && c[1] === 'a1' && c[2] === 'leg1'));

    // Both taps again are idempotent.
    const againTake = await h.svc.takeOver(newId, { username: 'New Driver' }, { km: 1100, photo: { buffer: Buffer.from('x'), size: 1 } });
    assert.strictEqual(againTake.alreadyDone, true);
    const againAck = await h.svc.acknowledgeHandover('leg1', { username: 'Old Driver' });
    assert.strictEqual(againAck.alreadyDone, true);
  });

  await test('Admin confirmHandover(): works after new driver handover odometer, closes old leg and returns trip to STARTED', async () => {
    const h = buildHandoverMock('C4');
    await h.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Handover' }, ACTOR);
    const newId = h.a.activeLegId;
    const pre = await h.svc.takeOver(newId, { username: 'New Driver' }, { km: 1200, photo: { buffer: Buffer.from('x'), size: 1 } });
    assert.strictEqual(pre.completed, false);
    let res = await h.svc.confirmHandover('r1', '  Previous driver unreachable  ', ACTOR);
    assert.deepStrictEqual(res, { success: true, status: 'STARTED', assignmentId: 'a1', oldLegId: 'leg1' });
    assert.strictEqual(h.trip.status, 'STARTED');
    assert.strictEqual(h.legs.leg1.status, 'COMPLETED');
    assert.ok(h.legs.leg1.handoverConfirmedAt instanceof Date);
    assert.strictEqual(h.legs[newId].status, 'DEPARTED');
    assert.strictEqual(h.a.startOdoKm, 1200);
    const audit = h.audits.find((x) => x.action === 'CAR_HANDOVER_ADMIN_CONFIRMED');
    assert.ok(audit && audit.newValue.reason === 'Previous driver unreachable');
    assert.ok(h.tgCalls.some((c) => c[0] === 'onHandoverCompleted' && c[1] === 'a1' && c[2] === 'leg1'));

    // Without the new driver's handover odometer Administration cannot confirm.
    const h2 = buildHandoverMock('C4');
    await h2.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Handover' }, ACTOR);
    let err: any = null;
    try { await h2.svc.confirmHandover('r1', 'too early', ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /handover odometer first/i.test(err.message), err?.message);
  });

  await test('Handover guards: same vehicle only, no change after Back at Office (C5), blocked while WAITING_HANDOVER', async () => {
    const taker = buildHandoverMock('C3');
    let err: any = null;
    try { await taker.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Swap car' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /only a new driver can take over the same vehicle/i.test(err.message), err?.message);

    const same = buildHandoverMock('C4');
    err = null;
    try { await same.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd1', reason: 'No change' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /different vehicle or driver/i.test(err.message), err?.message);
    err = null;
    try { await same.svc.reassign('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Car-only change after departure' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /After departure change both vehicle and driver/i.test(err.message), err?.message);

    const c5 = buildHandoverMock('C4');
    c5.a.driverBackAtOfficeAt = new Date('2026-12-28T07:00:00Z');
    err = null;
    try { await c5.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Late change' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /\(C5\)/.test(err.message), err?.message);

    const waiting = buildHandoverMock('C4');
    await waiting.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd2', reason: 'Handover' }, ACTOR);
    err = null;
    try { await waiting.svc.reassign('r1', { vehicleId: 'v1', driverId: 'd1', reason: 'Change again' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /already waiting/i.test(err.message), err?.message);
    err = null;
    try { await waiting.svc.reportIssue('r1', { reason: 'Flat tyre' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /Handover in progress/i.test(err.message), err?.message);

    // Take Over odometer validation.
    err = null;
    try { await waiting.svc.takeOver(waiting.a.activeLegId, { username: 'New Driver' }, { km: 900, photo: { buffer: Buffer.from('x'), size: 1 } }); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /cannot be less than the departure reading/i.test(err.message), err?.message);
    err = null;
    try { await waiting.svc.takeOver(waiting.a.activeLegId, { username: 'New Driver' }, { km: 1200 }); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /handover odometer reading and its photo/i.test(err.message), err?.message);
  });

  await test('controller/module/CarPanel wire Take Over, Hand Over and admin handover confirmation', async () => {
    const calls: any[] = [];
    const fakeThis = {
      cars: {
        confirmHandover: async (...a: any[]) => { calls.push(['confirm', ...a]); return {}; },
        takeOver: async (...a: any[]) => { calls.push(['takeover', ...a]); return {}; },
        acknowledgeHandover: async (...a: any[]) => { calls.push(['handover', ...a]); return {}; },
      },
      actor: () => ACTOR,
    };
    await CarsController.prototype.confirmHandover.call(fakeThis, {}, 'r1', { reason: 'Admin confirm' });
    assert.deepStrictEqual(calls[0].slice(0, 3), ['confirm', 'r1', 'Admin confirm']);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.confirmHandover), [PERMISSIONS.CARS_ASSIGN]);

    const beBase = path.join(__dirname, '..');
    const mod = fs.readFileSync(path.join(beBase, 'src', 'cars', 'cars.module.ts'), 'utf8');
    assert.ok(mod.includes('handoverRef') && mod.includes('takeOver') && mod.includes('acknowledgeHandover'), 'CarsModule wires handoverRef');
    const ctrl = fs.readFileSync(path.join(beBase, 'src', 'cars', 'cars.controller.ts'), 'utf8');
    assert.ok(ctrl.includes('confirm-handover') && ctrl.includes('confirmHandover'), 'confirm-handover route wired');
    const leg = fs.readFileSync(path.join(beBase, 'src', 'cars', 'leg-model.ts'), 'utf8');
    assert.ok(leg.includes("'WAITING_HANDOVER'"), 'leg status includes WAITING_HANDOVER');
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const panel = fs.readFileSync(path.join(feBase, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('Waiting handover') && panel.includes('Confirm handover (Admin)') && panel.includes('/confirm-handover'), 'CarPanel handover banner + admin confirm wired');
    assert.ok(panel.includes('waitingHandover') && panel.includes('canChangeDriverHandover'), 'CarPanel opens Change vehicle / driver for live handover');
  });

  function buildTelegramHandover(kind: 'C3' | 'C4' | 'OLD', ackResult?: any) {
    const calls: any[] = [];
    const takeoverCalls: any[] = [];
    const ackCalls: any[] = [];
    const sends: any[] = [];
    const rowA: any = {
      id: 'a1', requestId: 'r1', driverId: 'd2', vehicleId: 'v1', assignedById: 'u9',
      telegramMessageId: '999', assignedAt: new Date(), releasedAt: null,
      driverNotedAt: null, driverArrivedAt: null, departedAt: new Date(), driverBackAtOfficeAt: null,
      startOdoKm: 1000, endOdoKm: null, pendingOdoStage: null, pendingOdoPhoto: null,
      pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null, issueReportedAt: null,
      activeLegId: 'leg2',
      trip: { id: 't1', status: kind === 'C4' ? 'WAITING_HANDOVER' : 'NOT_STARTED' },
      activeLeg: null,
      driver: { id: 'd2', name: 'New Driver', telegramChatId: '4242' },
      vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Probox' },
      carRequest: {
        pickupLocation: 'Office', destination: 'Site', startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z'),
        timeSlot: 'FULL_DAY', purpose: 'Site visit', sharedTripId: null, passengers: 1,
      },
      request: {
        id: 'r1', docNumber: 'CAR-202612-0210', status: 'IN_PROGRESS', requesterId: 'u1',
        requester: { fullName: 'Requester', telegramChatId: null, employee: { phone: '09' } },
      },
    };
    const newLeg: any = {
      id: 'leg2', assignmentId: 'a1', requestId: 'r1', seq: 2,
      status: kind === 'C4' ? 'WAITING_HANDOVER' : 'READY',
      handoverFromLegId: 'leg1', takeoverAt: null, handoverOdoKm: null, handoverOdoPhoto: null, handoverOdoAt: null,
      handoverConfirmedAt: null, telegramMessageId: null,
      driver: { id: 'd2', name: 'New Driver', telegramChatId: '4242' },
      vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Probox' },
      request: { id: 'r1', docNumber: 'CAR-202612-0210', status: 'IN_PROGRESS' },
      assignment: rowA,
    };
    rowA.activeLeg = newLeg;
    const oldLeg: any = {
      id: 'leg1', assignmentId: 'a1', requestId: 'r1', seq: 1, status: 'DEPARTED',
      handoverFromLegId: null, takeoverAt: null, handoverOdoKm: null, handoverOdoPhoto: null, handoverOdoAt: null,
      handoverConfirmedAt: null, telegramMessageId: '555',
      driver: { id: 'd1', name: 'Old Driver', telegramChatId: '4242' },
      vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Probox' },
      request: { id: 'r1', docNumber: 'CAR-202612-0210', status: 'IN_PROGRESS' },
      assignment: rowA,
    };
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      permission: { findMany: async () => [] },
      requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }), update: async () => ({}) },
      telegramInboundMessage: { findFirst: async () => null },
      notification: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
      driver: { findFirst: async () => ({ id: 'd2' }), findUnique: async () => ({ name: 'New Driver', telegramChatId: '4242' }), update: async () => ({}) },
      vehicle: { update: async () => ({}) },
      user: { findUnique: async () => null },
      carAssignment: {
        findUnique: async () => rowA,
        findFirst: async () => null,
        findMany: async () => [],
        update: async (args: any) => { Object.assign(rowA, args.data ?? {}); return rowA; },
      },
      carTripLeg: {
        findUnique: async (args: any) => (args.where.id === 'leg1' ? oldLeg : args.where.id === 'leg2' ? newLeg : null),
        update: async (args: any) => {
          if (args.where.id === 'leg1') Object.assign(oldLeg, args.data ?? {});
          else if (args.where.id === 'leg2') Object.assign(newLeg, args.data ?? {});
          return {};
        },
        updateMany: async (args: any) => {
          if (args.where.id === 'leg1') { Object.assign(oldLeg, args.data ?? {}); return { count: 1 }; }
          if (args.where.id === 'leg2') { Object.assign(newLeg, args.data ?? {}); return { count: 1 }; }
          return { count: 0 };
        },
      },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma,
      { log: async () => {} } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    bindTelegramApi(svc, calls, { fileBytes: Buffer.from('jpeg-bytes') });
    svc.inbound = { capture: async () => ({ id: 'in-1', announcementId: null }), markHandled: async () => undefined };
    svc.odoRef = { capture: async () => ({}) };
    svc.sendAssignment = async (...args: any[]) => { sends.push(args); };
    svc.handoverRef = {
      takeOver: async (...args: any[]) => { takeoverCalls.push(args); return { completed: true, assignmentId: 'a1', requestId: 'r1', status: 'STARTED' }; },
      acknowledge: async (...args: any[]) => { ackCalls.push(args); return ackResult ?? { completed: false, assignmentId: 'a1', requestId: 'r1', status: 'WAITING_HANDOVER' }; },
    };
    const messages = () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? c.text ?? ''));
    const edits = () => calls.filter((c) => c.method === 'editMessageText');
    return {
      svc, calls, takeoverCalls, ackCalls, sends, rowA, newLeg, oldLeg,
      last: () => messages().slice(-1)[0] ?? '',
      lastEdit: () => edits().slice(-1)[0],
      toast: () => String(calls.filter((c) => c.method === 'answerCallbackQuery').slice(-1)[0]?.payload?.text ?? ''),
    };
  }

  await test('Telegram keyboard: Take Over button for C3/C4, disabled while waiting handover odometer, normal otherwise', async () => {
    const h = buildTelegramHandover('C3');
    const kC3 = h.svc.assignmentKeyboard({ activeLeg: h.newLeg, trip: { status: 'NOT_STARTED' } }, 'a1');
    assert.deepStrictEqual(kC3, { inline_keyboard: [[{ text: '🤝 Take Over', callback_data: 'takeover:leg2' }]] });
    const kC4 = h.svc.assignmentKeyboard({ activeLeg: { ...h.newLeg, status: 'WAITING_HANDOVER' }, trip: { status: 'WAITING_HANDOVER' } }, 'a1');
    assert.deepStrictEqual(kC4, { inline_keyboard: [[{ text: '🤝 Take Over', callback_data: 'takeover:leg2' }]] });
    const kWait = h.svc.assignmentKeyboard({ activeLeg: { ...h.newLeg, status: 'WAITING_HANDOVER', takeoverAt: new Date() }, trip: { status: 'WAITING_HANDOVER' } }, 'a1');
    assert.deepStrictEqual(kWait, { inline_keyboard: [[{ text: '⏳ 🤝 Take Over', callback_data: 'noop:a1' }]] });
    const kNormal = h.svc.assignmentKeyboard({ driverNotedAt: null, trip: { status: 'NOT_STARTED' } }, 'a1');
    assert.ok(JSON.stringify(kNormal).includes('noted:a1'), 'normal stage buttons remain');
  });

  await test('Telegram C3 Take Over callback calls handoverRef.takeOver with no odometer', async () => {
    const h = buildTelegramHandover('C3');
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'takeover:leg2', 'cb-to', 999));
    assert.strictEqual(h.takeoverCalls.length, 1);
    assert.deepStrictEqual(h.takeoverCalls[0], ['leg2', { username: 'New Driver' }]);
    assert.match(h.toast(), /လက်ခံယူမှု အတည်ပြုပြီး/);
  });

  await test('Telegram C4 Take Over collects photo + handover odometer, validates, and keeps draft on bad number', async () => {
    const h = buildTelegramHandover('C4');
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'takeover:leg2', 'cb-to', 999));
    assert.match(h.toast(), /ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံ/);
    assert.match(h.last(), /လက်ခံယူရန် — ဒက်ရှ်ဘုတ် odometer/);
    await dispatchUpdate(h.svc, photoUpdate('4242', 'file-9'));
    assert.match(h.last(), /လွှဲပြောင်း odometer ဂဏန်းကို/);
    await dispatchUpdate(h.svc, messageUpdate('4242', '12.5'));
    assert.match(h.last(), /ကိန်းပြည့် ကီလိုမီတာ/);
    assert.strictEqual(h.takeoverCalls.length, 0, 'bad number does not call service');
    await dispatchUpdate(h.svc, messageUpdate('4242', '45,210'));
    assert.strictEqual(h.takeoverCalls.length, 1);
    assert.strictEqual(h.takeoverCalls[0][0], 'leg2');
    assert.deepStrictEqual(h.takeoverCalls[0][1], { username: 'New Driver' });
    assert.strictEqual(h.takeoverCalls[0][2].km, 45210);
    assert.strictEqual(h.takeoverCalls[0][2].photo.buffer.toString(), 'jpeg-bytes');
    assert.strictEqual(h.sends.length, 1, 'new driver card repainted');
    assert.match(h.last(), /လက်ခံယူပြီးပါပြီ/);
  });

  await test('Telegram Hand Over callback records confirmation, stamps waiting/done card and toasts', async () => {
    const h = buildTelegramHandover('OLD');
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'handover:leg1', 'cb-ho', 555));
    assert.strictEqual(h.ackCalls.length, 1);
    assert.deepStrictEqual(h.ackCalls[0], ['leg1', { username: 'Old Driver' }]);
    assert.match(h.toast(), /Hand Over မှတ်တမ်းတင်ပြီး/);
    const edit = h.lastEdit();
    assert.ok(edit, 'old card edited in place');
    assert.match(String(edit.payload?.text ?? ''), /Hand Over မှတ်တမ်းတင်ပြီး/);
    assert.deepStrictEqual(edit.payload?.reply_markup, { inline_keyboard: [] });
    assert.strictEqual(h.sends.length, 1, 'new driver card refreshed');

    const done = buildTelegramHandover('OLD', { completed: true, assignmentId: 'a1', requestId: 'r1' });
    await dispatchUpdate(done.svc, callbackUpdate('4242', 'handover:leg1', 'cb-ho2', 555));
    assert.match(done.toast(), /လွှဲပြောင်းမှု ပြီးဆုံးပြီး/);
    assert.match(String(done.lastEdit().payload?.text ?? ''), /လွှဲပြောင်းမှု ပြီးဆုံးပါပြီ/);
  });

  await test('Driver handover templates are wired in Settings and Telegram source', async () => {
    const beBase = path.join(__dirname, '..');
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const tg = fs.readFileSync(path.join(beBase, 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    const tpl = fs.readFileSync(path.join(beBase, 'src', 'settings', 'driver-templates.ts'), 'utf8');
    const settings = fs.readFileSync(path.join(beBase, 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const feSettings = fs.readFileSync(path.join(feBase, 'pages', 'Settings.tsx'), 'utf8');
    for (const key of ['btnTakeOver', 'btnHandOver', 'handoverRequestText', 'handoverCardWaiting', 'handoverCardDone', 'takeoverAskPhoto', 'takeoverAskOdo', 'takeoverOdoNeedsPhoto', 'takeoverOdoInvalid', 'takeoverPhotoTooBig', 'takeoverPhotoGetFailed', 'takeoverCancelled', 'takeoverDone', 'takeoverWaitingHandover', 'takeoverStartToast', 'takeoverDoneToast', 'takeoverWaitingHandoverToast', 'handoverRecordedToast', 'handoverDoneToast']) {
      assert.ok(tpl.includes(`${key}:`), `template ${key} defined`);
      assert.ok(tg.includes(`t.${key}`), `template ${key} used in Telegram service`);
      assert.ok(settings.includes(key), `template ${key} in Settings DTO`);
      assert.ok(feSettings.includes(`'${key}'`), `template ${key} in Settings UI`);
    }
    assert.ok(feSettings.includes('Driver handover'), 'Settings handover group present');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
