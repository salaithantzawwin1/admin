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
const { TelegramService } = require('../src/telegram/telegram.service');
const {
  bindTelegramApi, callbackUpdate, dispatchUpdate, messageUpdate, photoUpdate, withTelegramConfig,
} = require('./telegram-harness');

const ACTOR = { userId: 'u9', username: 'admin' };
const START = new Date('2026-12-28T02:00:00Z');
const END = new Date('2026-12-28T08:00:00Z');

function buildIssueMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const notified: any[] = [];
  const notifiedMany: any[] = [];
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
    prisma, { usersWithPermissions: async () => ['u2', 'u9'] } as any, {} as any,
    {
      notify: async (n: any) => { notified.push(n); return n; },
      notifyMany: async (userIds: string[], n: any) => { notifiedMany.push({ userIds, ...n }); },
    } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any, {} as any, {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, audits, changeLogs, updates, notified, notifiedMany };
}

function buildReplacementMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const notified: any[] = [];
  const updates: any = { vehicle: [], driver: [], carAssignment: [], carTrip: [], carRequest: [], asset: [], maintenanceRecord: [] };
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
    vehicle: { vehicleNo: 'V1', brandModel: 'Probox' }, assignment,
  };
  const tx: any = {
    asset: {
      findUnique: async () => null,
      create: async (args: any) => { updates.asset.push(args); return { id: 'ast1', assetCode: args.data.assetCode }; },
      update: async (args: any) => { updates.asset.push(args); return {}; },
    },
    maintenanceRecord: {
      create: async (args: any) => { updates.maintenanceRecord.push(args); return { id: 'mr1', code: args.data.code }; },
    },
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
    prisma, {} as any, { next: async () => 'MRC-2612-0001' } as any,
    { notify: async (n: any) => { notified.push(n); return n; } } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    { sendAssignment: async (id: string) => { sends.push(id); } } as any, {} as any,
    { publish: () => undefined } as any,
  );
  svc.driverClash = async () => null;
  return { svc, audits, changeLogs, updates, sends, notified };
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

  await test('reportIssue(): moves started trip to WAITING_REPLACEMENT, stores reason/location and notifies requester+admins', async () => {
    const { svc, audits, changeLogs, updates, notified, notifiedMany } = buildIssueMock();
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
    assert.strictEqual(notified.length, 1);
    assert.strictEqual(notified[0].userId, 'u1');
    assert.strictEqual(notified[0].type, 'CAR_WAITING_REPLACEMENT');
    assert.ok(/Flat tyre/.test(notified[0].body) && /Highway/.test(notified[0].body));
    assert.strictEqual(notifiedMany.length, 1);
    assert.deepStrictEqual(notifiedMany[0].userIds, ['u2'], 'admins except actor/requester notified');
    assert.strictEqual(notifiedMany[0].type, 'CAR_WAITING_REPLACEMENT');
  });

  await test('reportIssue(): validates and stores car A end odometer + photo evidence', async () => {
    const { svc, audits, updates, notified } = buildIssueMock();
    svc.odoCapture = { storePhoto: async () => ({ stored: 'issue-odo.jpg', replaced: null }) };
    const res = await svc.reportIssue('r1', {
      reason: 'Flat tyre', location: 'Highway', endOdoKm: '12345',
      photo: { buffer: Buffer.from('fake-image'), size: 10 },
    }, ACTOR);
    assert.strictEqual(res.status, 'WAITING_REPLACEMENT');
    assert.strictEqual(updates.carAssignment[0].data.endOdoKm, 12345);
    assert.strictEqual(updates.carAssignment[0].data.endOdoPhoto, 'issue-odo.jpg');
    assert.ok(updates.carAssignment[0].data.endOdoAt instanceof Date);
    assert.strictEqual(audits.find((a) => a.action === 'CAR_ISSUE_REPORTED').newValue.endOdoKm, 12345);
    assert.ok(/End odometer: 12345 km/.test(notified[0].body));

    const noPhoto = buildIssueMock();
    let err: any = null;
    try { await noPhoto.svc.reportIssue('r1', { reason: 'Flat tyre', endOdoKm: '120' }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /Attach the odometer photo/i.test(err.message), err?.message);
    const photoOnly = buildIssueMock();
    photoOnly.svc.odoCapture = { storePhoto: async () => ({ stored: 'x.jpg', replaced: null }) };
    err = null;
    try { await photoOnly.svc.reportIssue('r1', { reason: 'Flat tyre', photo: { buffer: Buffer.from('x') } }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /with its photo/i.test(err.message), err?.message);
    const badKm = buildIssueMock();
    err = null;
    try { await badKm.svc.reportIssue('r1', { reason: 'Flat tyre', endOdoKm: '12.5', photo: { buffer: Buffer.from('x') } }, ACTOR); } catch (e) { err = e; }
    assert.ok(err && err.status === 400 && /whole kilometres/i.test(err.message), err?.message);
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

  await test('assignReplacement(): refuses a replacement driver with an OPEN ferry trip', async () => {
    const { svc } = buildReplacementMock();
    svc.prisma.ferryTrip = {
      findFirst: async (args: any) => (args?.where?.driverId === 'd1' ? { id: 'ferry-1' } : null),
    };
    let err: any = null;
    try {
      await svc.assignReplacement('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Swap car' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err && /open ferry/i.test(err.message), `open ferry must block replacement, got: ${err?.message}`);
  });

  await test('assignReplacement(): old car goes UNDER_MAINTENANCE, maintenance record created, fresh cycle, audit + notifications + Telegram card', async () => {
    const { svc, audits, changeLogs, updates, sends, notified } = buildReplacementMock();
    const res = await svc.assignReplacement('r1', { vehicleId: 'v2', driverId: 'd1', reason: 'Swap car' }, ACTOR);
    assert.strictEqual(res.vehicleId, 'v2');
    assert.deepStrictEqual(updates.asset[0], {
      data: {
        assetCode: 'VEH-V1', vehicleId: 'v1', name: 'Fleet vehicle V1 — Probox', brand: 'Probox', status: 'MAINTENANCE',
        description: 'Fleet vehicle maintenance history (auto-created from car trip)',
      },
    });
    assert.strictEqual(updates.maintenanceRecord.length, 1);
    assert.strictEqual(updates.maintenanceRecord[0].data.code, 'MRC-2612-0001');
    assert.strictEqual(updates.maintenanceRecord[0].data.assetId, 'ast1');
    assert.strictEqual(updates.maintenanceRecord[0].data.type, 'CORRECTIVE');
    assert.strictEqual(updates.maintenanceRecord[0].data.status, 'OPEN');
    assert.strictEqual(updates.maintenanceRecord[0].data.problem, 'Flat tyre');
    assert.ok(/Replacement assigned for CAR-202612-0210/.test(updates.maintenanceRecord[0].data.note));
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
    assert.strictEqual(audit.newValue.maintenanceCode, 'MRC-2612-0001');
    assert.strictEqual(audit.newValue.maintenanceAssetCode, 'VEH-V1');
    assert.deepStrictEqual(sends, ['a1']);
    assert.strictEqual(notified.length, 1);
    assert.strictEqual(notified[0].userId, 'u1');
    assert.strictEqual(notified[0].type, 'CAR_REPLACEMENT_ASSIGNED');
    assert.ok(/V2 \(Starex\)/.test(notified[0].body) && /MRC-2612-0001/.test(notified[0].body));
  });

  await test('markIncomplete(): closing a waiting-replacement request creates a maintenance record and keeps the broken car UNDER_MAINTENANCE', async () => {
    process.env.CAR_LEG_MODEL = '0';
    const updates: any = { vehicle: [], driver: [], carRequest: [], carAssignment: [], carTrip: [], requestDocument: [], asset: [], maintenanceRecord: [] };
    const tx: any = {
      asset: {
        findUnique: async () => null,
        create: async (args: any) => { updates.asset.push(args); return { id: 'ast1', assetCode: args.data.assetCode }; },
      },
      maintenanceRecord: {
        create: async (args: any) => { updates.maintenanceRecord.push(args); return { id: 'mr1', code: args.data.code }; },
      },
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
            vehicle: { vehicleNo: 'V1', brandModel: 'Probox' },
            assignment: {
              id: 'a1', releasedAt: null, issueReportedAt: new Date(), issueReason: 'Flat tyre', issueLocation: 'Highway',
              trip: { status: 'WAITING_REPLACEMENT' },
            },
          },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    const svc: any = new CarsService(
      prisma, {} as any, { next: async () => 'MRC-2612-0002' } as any,
      { notify: async () => {} } as any, { log: async () => {} } as any, {} as any, {} as any, { publish: () => undefined } as any,
    );
    const res = await svc.markIncomplete('r1', 'No replacement car', ACTOR);
    assert.strictEqual(updates.maintenanceRecord.length, 1);
    assert.strictEqual(updates.maintenanceRecord[0].data.code, 'MRC-2612-0002');
    assert.strictEqual(updates.maintenanceRecord[0].data.assetId, 'ast1');
    assert.strictEqual(updates.maintenanceRecord[0].data.type, 'CORRECTIVE');
    assert.strictEqual(updates.maintenanceRecord[0].data.status, 'OPEN');
    assert.strictEqual(updates.maintenanceRecord[0].data.problem, 'Flat tyre');
    assert.ok(/INCOMPLETE/.test(updates.maintenanceRecord[0].data.note));
    assert.deepStrictEqual(updates.asset[0].data, {
      assetCode: 'VEH-V1', vehicleId: 'v1', name: 'Fleet vehicle V1 — Probox', brand: 'Probox', status: 'MAINTENANCE',
      description: 'Fleet vehicle maintenance history (auto-created from car trip)',
    });
    assert.strictEqual(updates.vehicle[0].data.status, 'UNDER_MAINTENANCE');
    assert.strictEqual(updates.driver[0].data.status, 'AVAILABLE');
    assert.strictEqual(updates.requestDocument[0].data.status, 'INCOMPLETE');
    assert.deepStrictEqual(res, { success: true, status: 'INCOMPLETE', maintenanceCode: 'MRC-2612-0002', maintenanceAssetCode: 'VEH-V1' });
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

  function buildTelegramIssue() {
    const calls: any[] = [];
    const issueCalls: any[] = [];
    const audits: any[] = [];
    const row: any = {
      id: 'a1', requestId: 'r1', driverId: 'd1', vehicleId: 'v1', assignedById: 'u9',
      telegramMessageId: '777', assignedAt: new Date(), releasedAt: null,
      driverNotedAt: new Date(), driverArrivedAt: new Date(), departedAt: new Date(), driverBackAtOfficeAt: null,
      startOdoKm: 1000, endOdoKm: null, pendingOdoStage: null, pendingOdoPhoto: null,
      pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null, issueReportedAt: null,
      driver: { id: 'd1', name: 'Driver One', telegramChatId: '4242' },
      vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Probox' },
      carRequest: {
        pickupLocation: 'Office', destination: 'Site', startDate: START, endDate: END,
        timeSlot: 'FULL_DAY', purpose: 'Site visit', sharedTripId: null, passengers: 1,
      },
      request: {
        id: 'r1', docNumber: 'CAR-202612-0210', status: 'IN_PROGRESS', requesterId: 'u1',
        requester: { fullName: 'Requester', telegramChatId: null, employee: { phone: '09' } },
      },
      trip: { id: 't1', status: 'STARTED' },
    };
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      permission: { findMany: async () => [] },
      requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }), update: async () => ({}) },
      telegramInboundMessage: { findFirst: async () => null },
      notification: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
      driver: { findFirst: async () => ({ id: 'd1' }), findUnique: async () => ({ name: 'Driver One', telegramChatId: '4242' }), update: async () => ({}) },
      vehicle: { update: async () => ({}) },
      user: { findUnique: async () => null },
      carAssignment: {
        findUnique: async () => row,
        findFirst: async () => null,
        findMany: async () => [],
        update: async (args: any) => { Object.assign(row, args.data ?? {}); return row; },
      },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma,
      { log: async (e: any) => audits.push(e) } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    bindTelegramApi(svc, calls, { fileBytes: Buffer.from('jpeg-bytes') });
    svc.inbound = { capture: async () => ({ id: 'in-1', announcementId: null }), markHandled: async () => undefined };
    svc.odoRef = { capture: async () => ({}) };
    svc.sendAssignment = async () => undefined;
    svc.issueRef = {
      report: async (...args: any[]) => { issueCalls.push(args); return { assignmentId: 'a1' }; },
    };
    const messages = () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? c.text ?? ''));
    return {
      svc, calls, issueCalls, row,
      last: () => messages().slice(-1)[0] ?? '',
      toast: () => String(calls.filter((c) => c.method === 'answerCallbackQuery').slice(-1)[0]?.payload?.text ?? ''),
    };
  }

  await test('Telegram Report Issue collects location, photo and End Odometer', async () => {
    const h = buildTelegramIssue();
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'issue:a1', 'cb-issue', 777));
    assert.match(h.toast(), /နေရာကို ရိုက်ထည့်ပါ/);
    assert.match(h.last(), /ကားပျက်သွားသည့် နေရာကို ရိုက်ထည့်ပါ/);

    await dispatchUpdate(h.svc, messageUpdate('4242', 'Highway 2, near mile 5'));
    assert.match(h.last(), /ဓာတ်ပုံကို ပို့ပါ/);

    await dispatchUpdate(h.svc, photoUpdate('4242', 'file-9'));
    assert.match(h.last(), /ပြီးဆုံး odometer ဂဏန်းကို/);

    await dispatchUpdate(h.svc, messageUpdate('4242', '45,210'));
    assert.strictEqual(h.issueCalls.length, 1, 'issueRef called once');
    const [requestId, reason, actor, details] = h.issueCalls[0];
    assert.strictEqual(requestId, 'r1');
    assert.strictEqual(reason, 'Reported by driver on Telegram');
    assert.deepStrictEqual(actor, { username: 'Driver One' });
    assert.strictEqual(details.location, 'Highway 2, near mile 5');
    assert.strictEqual(details.endOdoKm, 45210);
    assert.strictEqual(details.photo.buffer.toString(), 'jpeg-bytes');
    assert.match(h.last(), /ပြဿနာ တင်ပြပြီးပါပြီ/);
  });

  await test('Telegram Report Issue skip path and /cancel', async () => {
    const h = buildTelegramIssue();
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'issue:a1', 'cb-issue', 777));
    await dispatchUpdate(h.svc, messageUpdate('4242', 'Skip'));
    assert.match(h.last(), /ဓာတ်ပုံကို ပို့ပါ/);
    await dispatchUpdate(h.svc, messageUpdate('4242', 'Skip'));
    assert.match(h.last(), /ပြီးဆုံး odometer ဂဏန်းကို/);
    await dispatchUpdate(h.svc, messageUpdate('4242', 'Skip'));
    assert.strictEqual(h.issueCalls.length, 1);
    assert.deepStrictEqual(h.issueCalls[0][3], {}, 'no details when all skipped');
    assert.match(h.last(), /ပြဿနာ တင်ပြပြီးပါပြီ/);

    const c = buildTelegramIssue();
    await dispatchUpdate(c.svc, callbackUpdate('4242', 'issue:a1', 'cb-issue2', 777));
    await dispatchUpdate(c.svc, messageUpdate('4242', '/cancel'));
    assert.match(c.last(), /ပယ်ဖျက်ပြီးပါပြီ/);
    assert.strictEqual(c.issueCalls.length, 0, '/cancel clears draft without reporting');
  });

  await test('CarPanel + Telegram + CarsModule wire the Report Issue → Waiting Replacement → Assign Replacement flow', async () => {
    const beBase = path.join(__dirname, '..');
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const panel = fs.readFileSync(path.join(feBase, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('Waiting replacement') && panel.includes('/report-issue') && panel.includes('/assign-replacement') && panel.includes('Assign replacement') && panel.includes('Report issue'), 'CarPanel flow controls wired');
    assert.ok(panel.includes('car-issue-location') && panel.includes('car-issue-end-odo') && panel.includes('car-issue-photo') && panel.includes('FormData'), 'CarPanel issue location/photo/end odometer form wired');
    assert.ok(panel.includes('If you enter the end odometer, the odometer photo is required'), 'CarPanel hint states photo is required with end odometer');
    assert.ok(panel.includes('Attach the odometer photo for the end odometer') && panel.includes('Enter the car A end odometer with its photo') && panel.includes('whole kilometres'), 'CarPanel client validation matches server end odometer/photo rules');
    const tg = fs.readFileSync(path.join(beBase, 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("action === 'issue'") && tg.includes('callback_data: `issue:${assignmentId}`') && tg.includes('issueRef'), 'Telegram Report Issue button/callback wired');
    assert.ok(tg.includes('pendingIssue') && tg.includes('handleIssuePhoto') && tg.includes('handleIssueText') && tg.includes('endOdoKm'), 'Telegram Report Issue location/photo/End Odometer flow wired');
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
