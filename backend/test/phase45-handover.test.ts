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

const ACTOR = { userId: 'u9', username: 'admin' };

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
  svc.checkWindowConflicts = async () => ({
    conflicts: [
      { request: { docNumber: 'CAR-202612-0200' }, startDate: new Date('2026-12-28T02:00:00Z'), endDate: new Date('2026-12-28T08:00:00Z') },
      { request: { docNumber: 'CAR-202612-0201' }, startDate: new Date('2026-12-28T09:00:00Z'), endDate: new Date('2026-12-28T12:00:00Z') },
    ],
    blockedWindows: [],
    bufferMinutes: 15,
  });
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
    assert.deepStrictEqual(impact.windowConflicts.map((c: any) => c.request.docNumber), ['CAR-202612-0201'], 'own trip is filtered out');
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

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
