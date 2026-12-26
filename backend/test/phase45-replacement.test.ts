/**
 * Plan §15 Phase 5 — Report Issue → Waiting Replacement → Assign Replacement.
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

process.env.CAR_LEG_MODEL = '0';

const { CarsService } = require('../src/cars/cars.service');
const { CarsController } = require('../src/cars/cars.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');

const ACTOR = { userId: 'u9', username: 'admin' };
const START = new Date('2026-12-28T02:00:00Z');
const END = new Date('2026-12-28T08:00:00Z');

function buildIssueMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const updates: any = { carAssignment: [], carTrip: [] };
  const assignment: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    departedAt: new Date('2026-12-28T02:30:00Z'), driverNotedAt: null, driverArrivedAt: null,
    driverBackAtOfficeAt: null, trip: { id: 't1', status: 'STARTED' },
  };
  const tx: any = {
    carAssignment: { update: async (args: any) => { updates.carAssignment.push(args); return {}; } },
    carTrip: { update: async (args: any) => { updates.carTrip.push(args); return {}; } },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: 'log1' }; } },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0210', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', vehicleId: 'v1', driverId: 'd1', sharedTripId: null,
          startDate: START, endDate: END, assignment,
        },
      }),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  const svc: any = new CarsService(
    prisma, {} as any, {} as any, { notify: async () => {} } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any, {} as any, {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, audits, changeLogs, updates };
}

function buildReplacementMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const updates: any = { vehicle: [], driver: [], carAssignment: [], carTrip: [], carRequest: [] };
  const assignment: any = {
    id: 'a1', requestId: 'r1', carRequestId: null, vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    departedAt: new Date('2026-12-28T02:30:00Z'), issueReportedAt: new Date('2026-12-28T03:00:00Z'),
    issueReason: 'Flat tyre', issueLocation: 'Highway',
    driverNotedAt: new Date('2026-12-28T02:00:00Z'), driverArrivedAt: new Date('2026-12-28T02:10:00Z'),
    startOdoKm: 1000, startOdoPhoto: 'p.jpg', startOdoAt: new Date('2026-12-28T02:10:00Z'),
    driverBackAtOfficeAt: null, telegramMessageId: '42',
    trip: { id: 't1', status: 'WAITING_REPLACEMENT', startMileage: 1000, endMileage: null },
  };
  const cr: any = {
    id: 'cr1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', sharedTripId: null,
    driverRequired: true, startDate: START, endDate: END, destination: 'Site', pickupLocation: 'Office',
    vehicle: { vehicleNo: 'V1' }, assignment,
  };
  const tx: any = {
    vehicle: { update: async (args: any) => { updates.vehicle.push(args); return {}; } },
    driver: { update: async (args: any) => { updates.driver.push(args); return {}; } },
    carAssignment: { update: async (args: any) => { updates.carAssignment.push(args); return {}; } },
    carTrip: { update: async (args: any) => { updates.carTrip.push(args); return {}; } },
    carRequest: {
      count: async () => 0,
      findMany: async () => [],
      update: async (args: any) => { updates.carRequest.push(args); return {}; },
    },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: 'log1' }; } },
    ferryTrip: { findFirst: async () => null },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0210', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: cr,
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: 'V2', brandModel: 'Starex', status: 'AVAILABLE' }) },
    vehicleUnavailability: { findFirst: async () => null },
    carAssignment: {
      findMany: async () => [],
      findUnique: async () => ({ id: 'a1', vehicleId: 'v2', driverId: 'd1' }),
    },
    ferryTrip: { findFirst: async () => null },
    $transaction: async (fn: any) => fn(tx),
  };
  const sends: any[] = [];
  const svc: any = new CarsService(
    prisma, {} as any, {} as any, { notify: async () => {} } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    { sendAssignment: async (id: string) => { sends.push(id); } } as any, {} as any,
    { publish: () => undefined } as any,
  );
  svc.driverClash = async () => null;
  return { svc, audits, changeLogs, updates, sends };
}

(async () => {
  await test('reportIssue(): requires reason, departure and no duplicate report; route is guarded by cars.assign', async () => {
    let reads = 0;
    const prisma: any = { requestDocument: { findUnique: async () => { reads++; return null; } } };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
    let err: any = null;
    try { await svc.reportIssue('r1', { reason: '  ' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /reason is required/i.test(err.message));
    assert.strictEqual(reads, 0);

    const beforeDepart = buildIssueMock();
    beforeDepart.svc.prisma = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-202612-0210', docType: 'CAR_REQUEST', status: 'IN_PROGRESS',
          carRequest: { assignment: { id: 'a1', releasedAt: null, departedAt: null, trip: null } },
        }),
      },
    };
    err = null;
    try { await beforeDepart.svc.reportIssue('r1', { reason: 'Flat tyre' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /after departure/i.test(err.message), err?.message);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.reportIssue), [PERMISSIONS.CARS_ASSIGN]);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.assignReplacement), [PERMISSIONS.CARS_ASSIGN]);
  });

  await test('reportIssue(): moves started trip to WAITING_REPLACEMENT, stores reason/location and audits', async () => {
    const { svc, audits, changeLogs, updates } = buildIssueMock();
    const res = await svc.reportIssue('r1', { reason: '  Flat tyre  ', location: 'Highway' }, ACTOR);
    assert.strictEqual(res.status, 'WAITING_REPLACEMENT');
    assert.strictEqual(res.assignmentId, 'a1');
    assert.strictEqual(updates.carAssignment[0].where.id, 'a1');
    assert.ok(updates.carAssignment[0].data.issueReportedAt instanceof Date);
    assert.strictEqual(updates.carAssignment[0].data.issueReason, 'Flat tyre');
    assert.strictEqual(updates.carAssignment[0].data.issueLocation, 'Highway');
    assert.strictEqual(updates.carTrip[0].data.status, 'WAITING_REPLACEMENT');
    assert.strictEqual(changeLogs[0].changeType, 'ISSUE_REPORTED');
    assert.strictEqual(changeLogs[0].reason, 'Flat tyre');
    const audit = audits.find((a) => a.action === 'CAR_ISSUE_REPORTED');
    assert.ok(audit);
    assert.strictEqual(audit.newValue.reason, 'Flat tyre');
    assert.strictEqual(audit.newValue.location, 'Highway');
  });

  await test('reportIssue(): duplicate report is refused', async () => {
    const { svc } = buildIssueMock();
    const base = await svc.prisma.requestDocument.findUnique();
    base.carRequest.assignment.issueReportedAt = new Date();
    svc.prisma.requestDocument.findUnique = async () => base;
    let err: any = null;
    try { await svc.reportIssue('r1', { reason: 'Again' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && /already reported/i.test(err.message), err?.message);
  });

  await test('assignReplacement(): requires vehicleId, reported issue and a different vehicle', async () => {
    const { svc } = buildReplacementMock();
    let err: any = null;
    try { await svc.assignReplacement('r1', {}, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /vehicleId is required/i.test(err.message));

    err = null;
    try { await svc.assignReplacement('r1', { vehicleId: 'v1' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /different vehicle/i.test(err.message), err?.message);

    const base = await svc.prisma.requestDocument.findUnique();
    base.carRequest.assignment.issueReportedAt = null;
    svc.prisma.requestDocument.findUnique = async () => base;
    err = null;
    try { await svc.assignReplacement('r1', { vehicleId: 'v2' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /No issue is reported/i.test(err.message), err?.message);
  });

  await test('assignReplacement(): old car goes UNDER_MAINTENANCE, fresh assignment cycle, audit + Telegram card', async () => {
    const { svc, audits, changeLogs, updates, sends } = buildReplacementMock();
    const res = await svc.assignReplacement('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Swap car' }, ACTOR);
    assert.strictEqual(res.vehicleId, 'v2');
    assert.deepStrictEqual(updates.vehicle[0], { where: { id: 'v1' }, data: { status: 'UNDER_MAINTENANCE' } });
    assert.deepStrictEqual(updates.vehicle[1], { where: { id: 'v2' }, data: { status: 'IN_USE' } });
    assert.strictEqual(updates.carAssignment[0].data.vehicleId, 'v2');
    assert.strictEqual(updates.carAssignment[0].data.driverId, 'd1');
    assert.strictEqual(updates.carAssignment[0].data.driverNotedAt, null);
    assert.strictEqual(updates.carAssignment[0].data.departedAt, null);
    assert.strictEqual(updates.carAssignment[0].data.startOdoKm, null);
    assert.strictEqual(updates.carAssignment[0].data.issueReportedAt, null);
    assert.strictEqual(updates.carTrip[0].data.status, 'NOT_STARTED');
    assert.strictEqual(updates.carRequest[0].data.vehicleId, 'v2');
    assert.strictEqual(changeLogs[0].changeType, 'REPLACEMENT');
    assert.strictEqual(changeLogs[0].before.status, 'WAITING_REPLACEMENT');
    assert.strictEqual(changeLogs[0].after.vehicleId, 'v2');
    const audit = audits.find((a) => a.action === 'CAR_REPLACEMENT_ASSIGNED');
    assert.ok(audit);
    assert.strictEqual(audit.newValue.oldVehicleStatus, 'UNDER_MAINTENANCE');
    assert.deepStrictEqual(sends, ['a1']);
  });

  await test('markIncomplete(): closing a waiting-replacement request keeps the broken car UNDER_MAINTENANCE', async () => {
    process.env.CAR_LEG_MODEL = '0';
    const updates: any = { vehicle: [], driver: [], carRequest: [], carAssignment: [], carTrip: [], requestDocument: [] };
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
          id: 'r1', docNumber: 'CAR-202612-0210', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            id: 'cr1', vehicleId: 'v1', driverId: 'd1', sharedTripId: null,
            assignment: { id: 'a1', releasedAt: null, issueReportedAt: new Date(), trip: { status: 'WAITING_REPLACEMENT' } },
          },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, { notify: async () => {} } as any, { log: async () => {} } as any, {} as any, {} as any, { publish: () => undefined } as any);
    await svc.markIncomplete('r1', 'No replacement car', ACTOR);
    assert.strictEqual(updates.vehicle[0].data.status, 'UNDER_MAINTENANCE');
    assert.strictEqual(updates.driver[0].data.status, 'AVAILABLE');
    assert.strictEqual(updates.requestDocument[0].data.status, 'INCOMPLETE');
  });

  await test('controller forwards report-issue and assign-replacement', async () => {
    const calls: any[] = [];
    const fakeThis = {
      cars: {
        reportIssue: async (...a: any[]) => { calls.push(['issue', ...a]); return {}; },
        assignReplacement: async (...a: any[]) => { calls.push(['replacement', ...a]); return {}; },
      },
      actor: () => ACTOR,
    };
    await CarsController.prototype.reportIssue.call(fakeThis, {}, 'r1', { reason: 'Flat tyre', location: 'Highway' });
    await CarsController.prototype.assignReplacement.call(fakeThis, {}, 'r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Swap' });
    assert.deepStrictEqual(calls[0].slice(0, 3), ['issue', 'r1', { reason: 'Flat tyre', location: 'Highway' }]);
    assert.deepStrictEqual(calls[1].slice(0, 3), ['replacement', 'r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Swap' }]);
    let err: any = null;
    try { await CarsController.prototype.assignReplacement.call(fakeThis, {}, 'r1', {}); } catch (e) { err = e; }
    assert.ok(err && err.status === 400);
  });

  await test('CarPanel + Telegram + CarsModule wire the Report Issue → Waiting Replacement → Assign Replacement flow', async () => {
    const beBase = path.join(__dirname, '..');
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const panel = fs.readFileSync(path.join(feBase, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('Waiting replacement') && panel.includes('Waiting replacement') && panel.includes('/report-issue') && panel.includes('/assign-replacement') && panel.includes('Assign replacement') && panel.includes('Report issue'), 'CarPanel flow controls wired');
    const tg = fs.readFileSync(path.join(beBase, 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("action === 'issue'") && tg.includes('callback_data: `issue:${assignmentId}`') && tg.includes('issueRef'), 'Telegram Report Issue button/callback wired');
    const mod = fs.readFileSync(path.join(beBase, 'src', 'cars', 'cars.module.ts'), 'utf8');
    assert.ok(mod.includes('issueRef') && mod.includes('reportIssue'), 'CarsModule wires issueRef');
    const leg = fs.readFileSync(path.join(beBase, 'src', 'cars', 'leg-model.ts'), 'utf8');
    assert.ok(leg.includes("'WAITING_REPLACEMENT'"), 'leg status includes WAITING_REPLACEMENT');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
