/**
 * Phase 2C / Q18 — next-trip guard (2026-12-25).
 *
 * One driver, one live trip: a driver with any live assignment (Noted / Ready /
 * Departed / active) cannot take a second ride, even when the windows do not
 * overlap. Shared/convoy groups stay exempt (same sharedTripId); a different
 * group blocks. assign() checks before the window clash guard and re-checks
 * inside the transaction for race safety; the Telegram driver picker hides
 * busy drivers.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-next-trip-guard.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

const { CarsService } = require('../src/cars/cars.service');
const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');

const ACTOR = { userId: 'u-admin', username: 'admin' };
const MIN = 60_000;
const liveRow = (docNumber: string, sharedTripId: string | null = null) => ({
  id: 'a-' + docNumber,
  request: { docNumber, carRequest: { sharedTripId } },
});

function makeAssign(opts: {
  sharedTripId?: string | null;
  liveRows?: any[];
  txLiveRows?: any[];
  ferryDriver?: boolean;
  txFerryDriver?: boolean;
} = {}) {
  const start = new Date(Date.now() + 5 * 24 * 60 * MIN);
  const end = new Date(start.getTime() + 2 * 60 * MIN);
  const counters = { upserts: 0, tx: 0 };
  const liveRows = opts.liveRows ?? [];
  const txLiveRows = opts.txLiveRows ?? [];
  const tx: any = {
    carAssignment: {
      findMany: async (args: any) => {
        if (args?.where?.driverId) return txLiveRows;
        return [];
      },
      upsert: async () => { counters.upserts++; return { id: 'a-new' }; },
      findUnique: async () => null,
    },
    carRequest: { findMany: async () => [], update: async () => ({}) },
    requestDocument: { update: async () => ({}) },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}) },
    carTrip: { findUnique: async () => null, upsert: async () => ({}) },
    ferryTrip: {
      findFirst: async (args: any) =>
        opts.txFerryDriver && args?.where?.driverId ? { id: 'ferry-tx' } : null,
    },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0090', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u-req',
        carRequest: {
          id: 'cr1', requestId: 'r1', sharedTripId: opts.sharedTripId ?? null, assignment: null,
          startDate: start, endDate: end, passengers: 2, driverRequired: true, vehicleTypeRequired: null,
        },
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: 'Probox', status: 'AVAILABLE', capacity: 4, vehicleType: 'SEDAN' }) },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'Driver One' }), update: async () => ({}) },
    carAssignment: {
      findMany: async (args: any) => (args?.where?.driverId ? liveRows : []),
    },
    carRequest: { findFirst: async () => null, findMany: async () => [] },
    ferryTrip: {
      findFirst: async (args: any) =>
        opts.ferryDriver && args?.where?.driverId ? { id: 'ferry-1' } : null,
    },
    $transaction: async (fn: any) => { counters.tx++; return fn(tx); },
  };
  const notifications: any = { notify: async () => ({}), notifyMany: async () => ({}) };
  const svc: any = new CarsService(
    prisma,
    { forUser: async () => ['cars.assign'] } as any,
    {} as any,
    notifications,
    { log: async () => {} } as any,
    { sendAssignment: async () => {}, forgetOdometer: () => {} } as any,
    {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, counters };
}

async function main() {
  console.log('\n-- Phase 2C next-trip guard --');

  await test('assign() refuses a driver with another live trip even when windows do not overlap', async () => {
    const { svc, counters } = makeAssign({ liveRows: [liveRow('CAR-202612-0077')] });
    await assert.rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR),
      (e: any) => /CAR-202612-0077/.test(e.message) && /Back at Office/.test(e.message),
    );
    assert.strictEqual(counters.tx, 0, 'nothing is written when the driver still has a live trip');
  });

  await test('assign() allows a driver whose live trip is in the SAME shared group', async () => {
    const { svc, counters } = makeAssign({
      sharedTripId: 'group-1',
      liveRows: [liveRow('CAR-202612-0077', 'group-1')],
      txLiveRows: [liveRow('CAR-202612-0077', 'group-1')],
    });
    await svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR);
    assert.strictEqual(counters.upserts, 1, 'convoy partner assignment succeeds');
  });

  await test('assign() blocks a driver live trip from a DIFFERENT shared group', async () => {
    const { svc, counters } = makeAssign({
      sharedTripId: 'group-1',
      liveRows: [liveRow('CAR-202612-0081', 'group-2')],
    });
    await assert.rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR),
      /CAR-202612-0081/,
    );
    assert.strictEqual(counters.upserts, 0, 'a different convoy is not an exemption');
  });

  await test('assign() re-checks inside the transaction (concurrent assign race)', async () => {
    // pre-check sees nothing (the other assign has not committed yet), the tx re-check sees the row
    const { svc, counters } = makeAssign({ liveRows: [], txLiveRows: [liveRow('CAR-202612-0082')] });
    await assert.rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR),
      /CAR-202612-0082/,
    );
    assert.strictEqual(counters.tx, 1, 'tx ran');
    assert.strictEqual(counters.upserts, 0, 'second assign does not write');
  });

  await test('assign() refuses a driver with an OPEN ferry trip before any write', async () => {
    const { svc, counters } = makeAssign({ ferryDriver: true });
    await assert.rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR),
      (e: any) => /open ferry/i.test(e.message),
    );
    assert.strictEqual(counters.tx, 0, 'nothing is written while the driver holds an open ferry trip');
  });

  await test('assign() re-checks a driver open ferry trip inside the transaction (race)', async () => {
    const { svc, counters } = makeAssign({ txFerryDriver: true });
    await assert.rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, ACTOR),
      (e: any) => /open ferry/i.test(e.message),
    );
    assert.strictEqual(counters.tx, 1, 'tx ran');
    assert.strictEqual(counters.upserts, 0, 'second assign does not write');
  });

  await test('assign() self-drive (no driver) is unaffected', async () => {
    const { svc, counters } = makeAssign({ liveRows: [liveRow('CAR-202612-0077')] });
    await svc.assign('r1', { vehicleId: 'v1' }, ACTOR);
    assert.strictEqual(counters.upserts, 1, 'a car-only request still assigns');
  });

  await test('Telegram driver picker hides a driver with a live trip (same-group peer kept)', async () => {
    const sends: any[] = [];
    let driverArgs: any = null;
    let assignmentCalls = 0;
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-admin', username: 'admin' }) },
      requestDocument: {
        findUnique: async (args: any) => {
          if (args.select?.carRequest) return { carRequest: { startDate: new Date(Date.now() + 24 * 60 * MIN), endDate: new Date(Date.now() + 30 * 60 * MIN), sharedTripId: 'group-1' } };
          return { docNumber: 'CAR-202612-0090', status: 'APPROVED' };
        },
      },
      vehicle: { findUnique: async () => ({ vehicleNo: '1A-1111', brandModel: 'A' }) },
      driverAbsence: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
      carAssignment: {
        findMany: async () => {
          assignmentCalls++;
          return assignmentCalls === 1
            ? [
                { driverId: 'd-live', request: { carRequest: { sharedTripId: null } } },
                { driverId: 'd-peer', request: { carRequest: { sharedTripId: 'group-1' } } },
              ]
            : [];
        },
      },
      driver: {
        findMany: async (args: any) => { driverArgs = args; return []; },
      },
      ferryTrip: {
        findMany: async () => [{ driverId: 'd-ferry' }],
      },
    };
    const svc: any = new TelegramCarActionsService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      { answer: async () => {}, sendRaw: async (chat: string, text: string, extra?: any) => sends.push({ chat, text, extra }), editCallbackMessage: async () => {} } as any,
      { forUser: async () => ['cars.assign'] } as any,
    );
    (svc as any).pickTokens.set('tok', { requestId: 'r1', vehicleId: 'v1' });
    await svc.handleAction('wfa:pv:tok', 'chat-1', 'cb');
    assert.ok(driverArgs.where.id.notIn.includes('d-live'), 'driver with another live trip is hidden');
    assert.ok(driverArgs.where.id.notIn.includes('d-ferry'), 'driver with an open ferry trip is hidden');
    assert.ok(!driverArgs.where.id.notIn.includes('d-peer'), 'same convoy group peer stays available');
    assert.strictEqual(sends.length, 1, 'picker sent');
  });

  await test('template assignDriverHasLiveTrip is defaulted, editable and used by assign()', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const t: any = DEFAULT_DRIVER_TEMPLATES;
    assert.ok(t.assignDriverHasLiveTrip.includes('{doc}') && /Back at Office/.test(t.assignDriverHasLiveTrip));
    const dir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(dir, 'settings', 'settings.controller.ts'), 'utf8');
    assert.ok(dto.includes('assignDriverHasLiveTrip?:'), 'DTO exposes the key');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    assert.ok(settings.includes('assignDriverHasLiveTrip'), 'Settings editor shows the key');
    const carsSvc = fs.readFileSync(path.join(dir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(carsSvc.includes('assignDriverHasLiveTrip'), 'assign() uses the template');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(' - ' + f));
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
