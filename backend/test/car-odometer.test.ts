/**
 * Odometer (car kilo) tests — Ready / Back-at-office readings, trip usage and
 * the monthly per-vehicle total.
 *
 * Mock Prisma, REAL CarsService: the guards, the usage arithmetic and the
 * "stamp the stage through the driver-ack path" wiring are the logic under test.
 * No DB, no HTTP, no files written (the success case reuses a stored photo).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-odometer.test.ts
 */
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { CarsService, csvEsc } = require('../src/cars/cars.service');
const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { FleetService } = require('../src/fleet/fleet.service');
const { deriveLegOdoStatus } = require('../src/cars/leg-model');

const ACTOR = { userId: '11111111-1111-1111-1111-111111111111', username: 'admin' };
const ASSIGNMENT_ID = '22222222-2222-2222-2222-222222222222';
const REQUEST_ID = '33333333-3333-3333-3333-333333333333';
const VEHICLE_ID = '44444444-4444-4444-4444-444444444444';

/** Header-only PNG padded past the 10 KB file floor, with the given pixel size. */
function smallPng(width = 96, height = 96, padTo = 20 * 1024): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const iend = Buffer.alloc(12);
  iend.writeUInt32BE(0, 0);
  iend.write('IEND', 4, 'ascii');
  const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, iend]);
  return padTo > head.length ? Buffer.concat([head, Buffer.alloc(padTo - head.length)]) : head;
}

function assignment(over: Record<string, unknown> = {}) {
  return {
    id: ASSIGNMENT_ID,
    requestId: REQUEST_ID,
    vehicleId: VEHICLE_ID,
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    startOdoPhoto: null,
    endOdoKm: null,
    endOdoPhoto: null,
    vehicle: { id: VEHICLE_ID, vehicleNo: 'YGN-1234', currentMileage: 0 },
    request: { id: REQUEST_ID, docNumber: 'CAR-202611-0001' },
    ...over,
  };
}

function build(opts: { row?: any; lastReturn?: any; usageRows?: any[]; fuelRows?: any[]; syncError?: boolean; siblings?: any[]; gateErrorFor?: string } = {}) {
  const updates: any[] = [];
  const audits: any[] = [];
  const ackCalls: any[] = [];
  const gateCalls: Array<{ id: string; stage: string; actor?: any }> = [];
  const syncCalls: Array<{ assignmentId: string; stage: string; km: number; opts?: any }> = [];
  const vehicleUpdates: any[] = [];
  const findFirstCalls: any[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async () => opts.row ?? assignment(),
      findFirst: async (args: any) => {
        findFirstCalls.push(args);
        return opts.lastReturn ?? null;
      },
      update: async (args: any) => {
        updates.push(args);
        return { ...(opts.row ?? assignment()), ...args.data };
      },
      findMany: async (args?: any) => (args?.where?.id?.not ? (opts.siblings ?? []) : (opts.usageRows ?? [])),
    },
    carExpense: { findMany: async () => opts.fuelRows ?? [] },
    // option (b): captureOdometer() mirrors the reading onto the trip row
    carTrip: { upsert: async () => ({}), findUnique: async () => null },
    $transaction: async (fn: any) => fn(prisma),
    // the usage report also folds in ferry legs (added to the service after this
    // suite was written) — an empty fleet keeps these cases to car trips only
    ferryTrip: { findMany: async () => [] },
    vehicle: {
      update: async (args: any) => {
        vehicleUpdates.push(args);
        return {};
      },
    },
  };
  const audit: any = { log: async (payload: any) => audits.push(payload) };
  const doneCalls: string[] = [];
  const telegram: any = {
    syncLegCardsAfterCapture: async (assignmentId: string, stage: string, km: number, callOpts?: any) => {
      syncCalls.push({ assignmentId, stage, km, ...(callOpts ? { opts: callOpts } : {}) });
      if (opts.syncError) throw new Error('telegram down');
      return {};
    },
    // the capture path stamps through the kilo gate (same effect as the driver's
    // confirm card: Ready starts the trip, Back frees the car and closes it)
    finishKiloGate: async (id: string, stage: string, actor?: any) => {
      ackCalls.push({ id, action: stage === 'READY' ? 'arrived' : 'returned' });
      gateCalls.push({ id, stage, ...(actor ? { actor } : {}) });
      if (opts.gateErrorFor && id === opts.gateErrorFor) throw new Error('gate down');
      return {};
    },
    // the return reading can arrive after the tap — the same close must run
    completeAfterReturn: async (requestId: string) => {
      doneCalls.push(requestId);
      return {};
    },
  };
  const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, audit, telegram, {} as any, { publish: () => undefined } as any);
  return { svc, updates, audits, ackCalls, gateCalls, doneCalls, syncCalls, vehicleUpdates, findFirstCalls };
}

async function main() {
  await test('captureOdometer: a new reading without a photo is refused', async () => {
    const { svc } = build();
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR),
      /photo/i,
    );
  });

  await test('captureOdometer: a file that is not a real image is refused', async () => {
    const { svc } = build();
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, { buffer: Buffer.from('not an image at all') }, ACTOR),
      /JPEG, PNG or WebP/,
    );
  });

  await test('captureOdometer: a too-small photo is refused and audited (RC-14)', async () => {
    const { svc, audits } = build();
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, { buffer: smallPng(96, 96) }, ACTOR),
      /too small \(this one is 96×96 px\).*200 px on the short edge and 80,000 total pixels/,
    );
    const hit = audits.find((x) => x.action === 'CAR_ODOMETER_REJECTED');
    assert.ok(hit, 'photoguard refusal writes CAR_ODOMETER_REJECTED');
    assert.strictEqual(hit.recordId, REQUEST_ID);
    assert.strictEqual(hit.newValue.stage, 'READY');
    assert.strictEqual(hit.newValue.km, 45210);
    assert.strictEqual(hit.newValue.via, 'web');
    assert.ok(/96×96 px/.test(hit.newValue.reason), 'audit reason carries the actual size');
  });

  await test('captureOdometer: unknown stage and non-integer km are refused', async () => {
    const { svc } = build();
    await assert.rejects(() => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'NOPE', km: 1 }, undefined, ACTOR), /stage/i);
    await assert.rejects(() => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: '12.5' }, undefined, ACTOR), /whole kilometres/i);
  });

  await test('captureOdometer: the return reading cannot be below the departure reading', async () => {
    const { svc } = build({ row: assignment({ startOdoKm: 45210, startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }) });
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45200 }, undefined, ACTOR),
      /cannot be less than the departure reading/,
    );
  });

  await test('captureOdometer: a departure reading below the last return of the car is refused', async () => {
    const { svc } = build({ lastReturn: { endOdoKm: 45268, endOdoAt: new Date('2026-11-01T10:00:00Z') } });
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45200 }, undefined, ACTOR),
      /below the last recorded return/,
    );
  });

  await test('captureOdometer: a historical READY compares only with returns before that trip', async () => {
    const tripStart = new Date('2026-12-21T08:16:00.000Z');
    const { svc, findFirstCalls } = build({
      row: assignment({
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        assignedAt: new Date('2026-12-21T08:20:57.674Z'),
        carRequest: { sharedTripId: null, startDate: tripStart },
      }),
      lastReturn: { endOdoKm: 235554, endOdoAt: new Date('2026-12-18T10:29:52.911Z') },
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 235554 }, undefined, ACTOR);
    assert.strictEqual(res.startOdoKm, 235554);
    const where = findFirstCalls[0]?.where;
    const beforeBranch = (where?.OR || []).find((b: any) => b.endOdoAt?.lt) ?? where;
    assert.ok(beforeBranch?.endOdoAt?.lt instanceof Date, 'guard filters earlier returns only');
    assert.strictEqual(beforeBranch.endOdoAt.lt.toISOString(), tripStart.toISOString());
  });

  await test('captureOdometer: a late Telegram READY cannot overwrite a finished trip start reading', async () => {
    const { svc, updates, ackCalls } = build({
      row: assignment({
        startOdoKm: 167699,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoKm: 167700,
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-12-14T05:49:38.933Z'),
        driverBackAtOfficeAt: new Date('2026-12-14T05:56:51.957Z'),
        request: { id: REQUEST_ID, docNumber: 'CAR-202612-0040', status: 'COMPLETED' },
      }),
    });
    await assert.rejects(
      () => svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 167733 }, undefined, { username: 'driver-telegram' }),
      /trip is finished/i,
    );
    assert.strictEqual(updates.length, 0, 'no odometer write');
    assert.deepStrictEqual(ackCalls, [], 'no stage change');
  });

  await test('captureOdometer: saving READY in AMS stamps Ready (no separate override)', async () => {
    const { svc, ackCalls } = build({
      row: assignment({ startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }),
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, 'READY', 'the kilo itself moves the stage');
    assert.deepStrictEqual(ackCalls, [{ id: ASSIGNMENT_ID, action: 'arrived' }]);
  });

  await test('captureOdometer: saving BACK stamps the stage through the kilo gate and reports usage', async () => {
    const { svc, updates, audits, ackCalls } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        // photo already on file for the return stage (e.g. only the number was wrong)
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-11-02T08:00:00Z'),
      }),
      lastReturn: null,
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.strictEqual(res.usageKm, 58, 'usage = return - departure');
    assert.strictEqual(res.stamped, 'BACK', 'a missing Back-at-office tap is stamped by the same save');
    assert.deepStrictEqual(ackCalls, [{ id: ASSIGNMENT_ID, action: 'returned' }], 'the save itself closes the stage');
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].data.endOdoKm, 45268);
    assert.ok(audits.some((a: any) => a.action === 'CAR_ODOMETER_RECORDED' && a.newValue.km === 45268));
  });

  await test('captureOdometer: a correction keeps the previous kilo in the audit trail', async () => {
    const { svc, audits } = build({
      row: assignment({
        startOdoKm: 2351107,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 235107 }, undefined, ACTOR);
    const row = audits.find((a: any) => a.action === 'CAR_ODOMETER_RECORDED');
    assert.ok(row, 'the reading is audited');
    assert.strictEqual(row.newValue.km, 235107, 'the new number');
    assert.strictEqual(row.newValue.previousKm, 2351107, 'the number it replaced is kept, not lost');
  });

  await test('captureOdometer: a reading added after the tap does not move the tap', async () => {
    const { svc, ackCalls } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-11-02T08:00:00Z'),
        driverBackAtOfficeAt: new Date('2026-11-02T16:00:00Z'),
      }),
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45300 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, null);
    assert.deepStrictEqual(ackCalls, [], 'the stage was already stamped — manualAck must not run again');
  });

  await test('captureOdometer: a return reading that lands after the tap closes the request', async () => {
    // CAR-202612-0029: "Back at Office" was stamped by hand while the trip had
    // no return reading, so the auto-complete correctly refused. The reading
    // arrived later and only closed the trip row — the request stayed
    // IN_PROGRESS with releasedAt null for ever. The late reading must run the
    // same close once the mileage exists.
    const { svc, ackCalls, doneCalls } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-11-02T08:00:00Z'),
        driverBackAtOfficeAt: new Date('2026-11-02T16:00:00Z'),
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45300 }, undefined, ACTOR);
    assert.deepStrictEqual(ackCalls, [], 'the tap is not stamped a second time');
    assert.deepStrictEqual(doneCalls, [REQUEST_ID], 'the request is closed with the late reading');
  });

  await test('captureOdometer: a return reading with no tap only stamps, never closes twice', async () => {
    const { svc, ackCalls, doneCalls } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-11-02T08:00:00Z'),
      }),
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45300 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, 'BACK');
    assert.deepStrictEqual(ackCalls, [{ id: ASSIGNMENT_ID, action: 'returned' }]);
    assert.deepStrictEqual(doneCalls, [], 'the kilo gate path already closes it — no second close');
  });

  await test('captureOdometer: a departure reading never closes the request', async () => {
    const { svc, doneCalls } = build({
      row: assignment({
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        driverBackAtOfficeAt: new Date('2026-11-02T16:00:00Z'),
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR);
    assert.deepStrictEqual(doneCalls, []);
  });

  await test('captureOdometer: desk READY capture calls the Telegram leg-card sync hook once', async () => {
    const { svc, syncCalls } = build({ row: assignment({ startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }) });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR);
    assert.deepStrictEqual(syncCalls, [{ assignmentId: ASSIGNMENT_ID, stage: 'READY', km: 45210 }]);
  });

  await test('captureOdometer: desk BACK capture calls the Telegram leg-card sync hook once', async () => {
    const { svc, syncCalls, doneCalls } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        driverArrivedAt: new Date('2026-11-02T08:00:00Z'),
        driverBackAtOfficeAt: new Date('2026-11-02T16:00:00Z'),
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.deepStrictEqual(syncCalls, [{ assignmentId: ASSIGNMENT_ID, stage: 'BACK', km: 45268 }]);
    assert.deepStrictEqual(doneCalls, [REQUEST_ID], 'late return close still runs');
  });

  await test('captureOdometer: Telegram driver capture does not call the desk sync hook', async () => {
    const { svc, syncCalls } = build({ row: assignment({ startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }) });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, { username: 'driver-telegram' });
    assert.strictEqual(res.stamped, 'READY');
    assert.deepStrictEqual(syncCalls, []);
  });

  await test('captureOdometer: a Telegram sync failure does not undo the saved reading', async () => {
    const { svc, syncCalls, updates } = build({ row: assignment({ startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }), syncError: true });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, 'READY');
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(syncCalls.length, 1);
  });

  await test('captureOdometer: a shared ride stamps the partner stage, closes it and syncs its leg cards', async () => {
    const { svc, syncCalls, gateCalls } = build({
      row: assignment({
        carRequest: { sharedTripId: 'g1' },
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
      }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: null }],
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.deepStrictEqual(gateCalls, [
      { id: 'sibling-1', stage: 'BACK', actor: { username: ACTOR.username } },
      { id: ASSIGNMENT_ID, stage: 'BACK', actor: { userId: ACTOR.userId, username: ACTOR.username } },
    ], 'partner is stamped without the desk userId; own row keeps it');
    assert.deepStrictEqual(syncCalls, [
      { assignmentId: 'sibling-1', stage: 'BACK', km: 45268, opts: { requireExistingCard: true } },
      { assignmentId: ASSIGNMENT_ID, stage: 'BACK', km: 45268 },
    ]);
  });

  await test('captureOdometer: a Telegram driver capture on a shared ride stamps and syncs the partner booking', async () => {
    const { svc, syncCalls, gateCalls } = build({
      row: assignment({
        carRequest: { sharedTripId: 'g1' },
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
      }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: null }],
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, { username: 'driver-telegram' });
    assert.strictEqual(res.stamped, 'READY');
    assert.deepStrictEqual(gateCalls, [
      { id: 'sibling-1', stage: 'READY', actor: { username: 'driver-telegram' } },
      { id: ASSIGNMENT_ID, stage: 'READY', actor: { username: 'driver-telegram' } },
    ]);
    assert.deepStrictEqual(syncCalls, [
      { assignmentId: 'sibling-1', stage: 'READY', km: 45210, opts: { requireExistingCard: true } },
    ]);
  });

  await test('captureOdometer: desk READY capture stamps a shared sibling without a desk userId', async () => {
    const { svc, gateCalls } = build({
      row: assignment({ carRequest: { sharedTripId: 'g1' }, startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg' }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: null }],
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'READY', km: 45210 }, undefined, ACTOR);
    const sib = gateCalls.find((g) => g.id === 'sibling-1');
    assert.deepStrictEqual(sib, { id: 'sibling-1', stage: 'READY', actor: { username: ACTOR.username } });
    assert.strictEqual(sib && sib.actor.userId, undefined, 'no desk userId -> no unsolicited final card');
  });

  await test('captureOdometer: a shared sibling with Back already tapped still closes after the late reading', async () => {
    const { svc, gateCalls, doneCalls, syncCalls } = build({
      row: assignment({ carRequest: { sharedTripId: 'g1' }, endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg' }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: new Date('2026-11-02T16:00:00Z') }],
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.ok(gateCalls.some((g) => g.id === 'sibling-1' && g.stage === 'BACK'), 'sibling gate attempted');
    assert.deepStrictEqual(doneCalls, ['req-2'], 'late-return close runs for the sibling');
    assert.strictEqual(syncCalls[0].assignmentId, 'sibling-1');
  });

  await test('captureOdometer: a sibling sync failure does not undo the saved reading', async () => {
    const { svc, syncCalls, updates } = build({
      row: assignment({ carRequest: { sharedTripId: 'g1' }, endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg' }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: null }],
      syncError: true,
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, 'BACK');
    assert.strictEqual(syncCalls.length, 2, 'sibling sync and own hook both attempted');
    assert.ok(updates.some((u) => u.where.id === 'sibling-1'), 'partner reading still saved');
  });

  await test('captureOdometer: a sibling stage-gate failure does not undo the copied reading', async () => {
    const { svc, syncCalls, updates } = build({
      row: assignment({ carRequest: { sharedTripId: 'g1' }, endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg' }),
      siblings: [{ id: 'sibling-1', requestId: 'req-2', driverBackAtOfficeAt: null }],
      gateErrorFor: 'sibling-1',
    });
    const res = await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.strictEqual(res.stamped, 'BACK');
    assert.ok(updates.some((u) => u.where.id === 'sibling-1'), 'partner reading still saved');
    assert.ok(syncCalls.some((s) => s.assignmentId === 'sibling-1' && s.stage === 'BACK'), 'partner leg-card sync still attempted');
  });


  await test('vehicleUsage: sums completed trips per vehicle and flags a trip with no return reading', async () => {
    const rows = [
      {
        id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
        startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
        startOdoPhoto: 'p1.jpg', endOdoPhoto: null,
        driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
        request: { docNumber: 'CAR-202611-0001' }, carRequest: { destination: 'Mandalay', startDate: new Date('2026-11-02T01:00:00Z') },
      },
      {
        id: 'a2', vehicleId: 'v1', startOdoKm: 1040, endOdoKm: null,
        startOdoAt: new Date('2026-11-05T01:00:00Z'), endOdoAt: null,
        startOdoPhoto: null, endOdoPhoto: null,
        driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
        request: { docNumber: 'CAR-202611-0002' }, carRequest: { destination: 'Bago', startDate: new Date('2026-11-05T01:00:00Z') },
      },
      {
        id: 'a3', vehicleId: 'v2', startOdoKm: 500, endOdoKm: 560,
        startOdoAt: new Date('2026-11-03T01:00:00Z'), endOdoAt: new Date('2026-11-03T10:00:00Z'),
        startOdoPhoto: null, endOdoPhoto: 'p3.jpg',
        driver: { name: 'Daw Mya' }, vehicle: { vehicleNo: 'YGN-5678', brandModel: null },
        request: { docNumber: 'CAR-202611-0003' }, carRequest: { destination: 'Nay Pyi Taw', startDate: new Date('2026-11-03T01:00:00Z') },
      },
    ];
    const { svc } = build({ usageRows: rows });
    const res = await svc.vehicleUsage('2026-11');
    assert.strictEqual(res.month, '2026-11');
    assert.strictEqual(res.tripCount, 2, 'only trips with both readings count');
    assert.strictEqual(res.grandTotalKm, 100, '40 km + 60 km');
    assert.strictEqual(res.pendingCount, 1, 'the open trip is surfaced, not silently dropped');
    const v1 = res.vehicles.find((v: any) => v.vehicleId === 'v1');
    assert.strictEqual(v1.totalKm, 40);
    assert.strictEqual(v1.trips.length, 2);
    assert.strictEqual(v1.trips.filter((t: any) => !t.complete).length, 1);
    assert.deepStrictEqual(res.vehicles.map((v: any) => v.vehicleNo), ['YGN-1234', 'YGN-5678'], 'sorted by plate');
  });

  await test('vehicleUsage + CSV: skips a trip whose end reading is lower than its start (negative km)', async () => {
    const rows = [
      {
        id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
        startOdoAt: new Date('2026-12-02T01:00:00Z'), endOdoAt: new Date('2026-12-02T09:00:00Z'),
        startOdoPhoto: null, endOdoPhoto: null,
        driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
        request: { docNumber: 'CAR-202612-0001' }, carRequest: { destination: 'Mandalay', startDate: new Date('2026-12-02T01:00:00Z') },
      },
      {
        id: 'a2', vehicleId: 'v1', startOdoKm: 167733, endOdoKm: 167700,
        startOdoAt: new Date('2026-12-14T11:12:56Z'), endOdoAt: new Date('2026-12-14T05:58:11Z'),
        startOdoPhoto: null, endOdoPhoto: null,
        driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
        request: { docNumber: 'CAR-202612-0040' }, carRequest: { destination: 'Bago', startDate: new Date('2026-12-14T05:02:00Z') },
      },
    ];
    const { svc } = build({ usageRows: rows });
    const res = await svc.vehicleUsage('2026-12');
    assert.strictEqual(res.grandTotalKm, 40, 'invalid -33 km is excluded, not subtracted');
    assert.strictEqual(res.tripCount, 1);
    assert.strictEqual(res.pendingCount, 0, 'invalid row is not reported as waiting for a return reading');
    assert.strictEqual(res.vehicles[0].trips.length, 1, 'invalid row is not listed as a countable trip');
    const out = await svc.vehicleUsageCsv('2026-12');
    assert.ok(!out.csv.includes('CAR-202612-0040'), 'CSV excludes the invalid negative-distance row');
    assert.ok(out.csv.includes('ALL VEHICLES') && out.csv.includes(',40,'), 'CSV total matches the valid distance');
  });

  await test('vehicleUsage: a bad month is a 400, not an empty report', async () => {
    const { svc } = build({ usageRows: [] });
    await assert.rejects(() => svc.vehicleUsage('2026-13'), /2026-11/);
  });


  await test('captureOdometer: a shared ride copies the reading to the partner booking', async () => {
    const updated: any[] = [];
    const prisma: any = {
      carAssignment: {
        findUnique: async () => assignment({ carRequest: { sharedTripId: 'g1' }, endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg' }),
        findFirst: async () => null,
        update: async (args: any) => { updated.push(args); return {}; },
        findMany: async (args: any) => (args?.where?.carRequest ? [{ id: 'sibling-1', requestId: 'req-2' }] : []),
        count: async () => 1,
      },
      carTrip: { upsert: async () => ({}), findUnique: async () => null },
      $transaction: async (fn: any) => fn(prisma),
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, { manualAck: async () => ({}) }, {} as any, { publish: () => undefined });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.strictEqual(updated.length, 2, 'the own row and the partner booking');
    assert.deepStrictEqual(updated[1].where, { id: 'sibling-1' });
    assert.strictEqual(updated[1].data.endOdoKm, 45268, 'one physical drive, one reading');
  });

  await test('vehicleUsage: a shared ride is counted once, not once per booking', async () => {
    const row = (id: string, doc: string) => ({
      id, vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
      startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
      startOdoPhoto: 'p1.jpg', endOdoPhoto: 'p2.jpg',
      driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
      request: { docNumber: doc }, carRequest: { destination: 'Bago', startDate: new Date('2026-11-02T01:00:00Z'), sharedTripId: 'g1' },
    });
    const { svc } = build({ usageRows: [row('a1', 'CAR-1'), row('a2', 'CAR-2')] });
    const res = await svc.vehicleUsage('2026-11');
    assert.strictEqual(res.grandTotalKm, 40, 'the distance is counted once');
    assert.strictEqual(res.tripCount, 1);
    const v = res.vehicles[0];
    assert.strictEqual(v.trips.length, 2, 'both bookings are still listed');
    assert.strictEqual(v.trips.filter((t: any) => t.sharedDuplicate).length, 1);
    assert.strictEqual(v.trips.filter((t: any) => t.shared).length, 2);
    assert.strictEqual(res.pendingCount, 0, 'the partner booking must not look pending');
  });

  await test('vehicleUsageCsv: escapes commas and quotes, marks pending, subtotals + total', async () => {
    const { svc } = build({
      usageRows: [
        {
          id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
          startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
          request: { docNumber: 'CAR-1' }, carRequest: { destination: 'Bago, "East"', startDate: new Date('2026-11-01T18:00:00Z') },
        },
        {
          id: 'a2', vehicleId: 'v1', startOdoKm: 1040, endOdoKm: null,
          startOdoAt: new Date('2026-11-05T01:00:00Z'), endOdoAt: null,
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
          request: { docNumber: 'CAR-2' }, carRequest: { destination: 'Mandalay', startDate: new Date('2026-11-05T01:00:00Z') },
        },
      ],
    });
    const out = await svc.vehicleUsageCsv('2026-11');
    assert.strictEqual(out.filename, 'vehicle-usage-2026-11.csv');
    assert.ok(out.csv.startsWith('﻿'), 'Excel needs the UTF-8 BOM');
    assert.ok(out.csv.includes('"Bago, ""East"""'), 'commas and quotes are escaped');
    assert.ok(out.csv.includes('PENDING'), 'a trip without a return reading stays visible');
    assert.ok(out.csv.includes('SUBTOTAL') && out.csv.includes('ALL VEHICLES'));
    assert.ok(out.csv.includes(',40,'), 'the complete trip carries its distance');
  });

  await test('vehicleUsageCsv: escapes leading = + - @ to stop formula injection', async () => {
    const { svc } = build({
      usageRows: [
        {
          id: 'f1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
          startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: '@cmd' }, vehicle: { vehicleNo: '+v1', brandModel: '-model' },
          request: { docNumber: '=1+1' }, carRequest: { destination: '=SUM(1,2)', startDate: new Date('2026-11-01T18:00:00Z') },
        },
      ],
    });
    const out = await svc.vehicleUsageCsv('2026-11');
    assert.ok(out.csv.includes("'+v1,"), 'leading + is escaped');
    assert.ok(out.csv.includes("'-model,"), 'leading - is escaped');
    assert.ok(out.csv.includes("'@cmd,"), 'leading @ is escaped');
    assert.ok(out.csv.includes("'=1+1,"), 'leading = is escaped');
    const q = String.fromCharCode(34);
    assert.ok(out.csv.includes(q + "'=SUM(1,2)" + q), 'escaped value with a comma is still quoted');
    assert.ok(out.csv.includes('ALL VEHICLES'), 'plain labels are not changed');
  });

  await test('odometerMissingNudge: one nudge per assignment, with what is missing', async () => {
    const rows = [
      { id: 'a1', startOdoKm: null, endOdoKm: null, driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234' }, request: { id: 'r1', docNumber: 'CAR-202611-0001' } },
    ];
    const notified: any[] = [];
    const updates: any[] = [];
    const audits: any[] = [];
    const prisma: any = {
      carAssignment: {
        findMany: async () => rows,
        findUnique: async () => null,
        findFirst: async () => null,
        update: async (a: any) => { updates.push(a); return {}; },
        count: async () => 1,
      },
      auditLog: { create: async (a: any) => { audits.push(a); return {}; } },
    };
    const notifications: any = { notifyMany: async (ids: string[], data: any) => notified.push({ ids, data }) };
    const permissions: any = { usersWithPermissions: async () => ['admin-1', 'admin-2'] };
    const svc: any = new TripRemindersService(prisma, notifications, {} as any, permissions);
    await svc.odometerMissingNudge();
    assert.strictEqual(notified.length, 1, 'one message per assignment');
    assert.deepStrictEqual(notified[0].ids, ['admin-1', 'admin-2']);
    assert.ok(/departure/.test(notified[0].data.body) && /return/.test(notified[0].data.body));
    assert.strictEqual(notified[0].data.link, '/requests/r1');
    assert.ok(updates[0].data.odoNudgeAt instanceof Date, 'the nudge is stamped so it repeats at most daily');
    assert.strictEqual(audits[0].data.action, 'CAR_ODOMETER_NUDGE');
  });


  await test('vehicleUsage: fuel for the month is summed per vehicle and priced per km', async () => {
    const { svc } = build({
      usageRows: [
        {
          id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1100,
          startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux' },
          request: { docNumber: 'CAR-1' }, carRequest: { destination: 'Bago', startDate: new Date('2026-11-02T01:00:00Z') },
        },
      ],
      fuelRows: [
        { vehicleId: 'v1', amount: '90000' },
        { vehicleId: 'v1', amount: 50000 },
      ],
    });
    const res = await svc.vehicleUsage('2026-11');
    assert.strictEqual(res.vehicles[0].fuelCost, 140000);
    assert.strictEqual(res.vehicles[0].fuelCostPerKm, 1400, '140,000 MMK over 100 km');
    assert.strictEqual(res.grandTotalFuel, 140000);
    const csv = await svc.vehicleUsageCsv('2026-11');
    assert.ok(csv.csv.includes('Fuel cost (MMK)') && csv.csv.includes('1400'));
  });


  await test('addExpense: litres are stored for fuel and ignored for a toll', async () => {
    const created: any[] = [];
    const prisma: any = {
      requestDocument: { findUnique: async () => ({ requesterId: ACTOR.userId }) },
      carAssignment: { findUnique: async () => ({ id: ASSIGNMENT_ID, vehicleId: VEHICLE_ID, trip: { id: 't1' } }) },
      carExpense: { create: async (args: any) => { created.push(args.data); return { id: 'e1', ...args.data }; } },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined } as any, {} as any, {} as any, { publish: () => undefined } as any);
    await svc.addExpense(REQUEST_ID, { type: 'FUEL', amount: 90000, litres: 40 }, ACTOR);
    await svc.addExpense(REQUEST_ID, { type: 'TOLL', amount: 5000, litres: 40 }, ACTOR);
    assert.strictEqual(Number(created[0].litres), 40, 'fuel keeps the litres');
    assert.strictEqual(created[1].litres, undefined, 'a toll never carries litres');
    await assert.rejects(() => svc.addExpense(REQUEST_ID, { type: 'FUEL', amount: 90000, litres: -1 }, ACTOR), /Litres/);
  });

  await test('vehicleUsage: fuel litres, price per litre and the service-due position', async () => {
    const { svc } = build({
      usageRows: [
        {
          id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1100,
          startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: 'U Aung' },
          vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux', currentMileage: 50500, serviceIntervalKm: 5000, lastServiceKm: 45000 },
          request: { docNumber: 'CAR-1' }, carRequest: { destination: 'Bago', startDate: new Date('2026-11-02T01:00:00Z') },
        },
      ],
      fuelRows: [{ vehicleId: 'v1', amount: '46000', litres: '10' }],
    });
    const res = await svc.vehicleUsage('2026-11');
    const v = res.vehicles[0];
    assert.strictEqual(v.fuelLitres, 10);
    assert.strictEqual(v.fuelPricePerLitre, 4600, '46,000 MMK for 10 L');
    assert.strictEqual(v.sinceServiceKm, 5500);
    assert.strictEqual(v.serviceDue, true, '5,500 km since service on a 5,000 km interval');
    assert.strictEqual(res.grandTotalFuelLitres, 10);
    const csv = await svc.vehicleUsageCsv('2026-11');
    assert.ok(csv.csv.includes('Fuel litres') && csv.csv.includes('Price per litre'));
  });

  await test('serviceDueNudge: only the vehicle past its interval is reminded, once', async () => {
    const notified: any[] = [];
    const stamped: any[] = [];
    const prisma: any = {
      vehicle: {
        findMany: async () => [
          { id: 'v1', vehicleNo: 'YGN-1234', currentMileage: 50500, serviceIntervalKm: 5000, lastServiceKm: 45000, serviceNudgedAt: null },
          { id: 'v2', vehicleNo: 'YGN-5678', currentMileage: 49000, serviceIntervalKm: 5000, lastServiceKm: 45000, serviceNudgedAt: null },
          { id: 'v3', vehicleNo: 'YGN-9999', currentMileage: 60000, serviceIntervalKm: 5000, lastServiceKm: 45000, serviceNudgedAt: new Date() },
        ],
        updateMany: async (args: any) => { stamped.push(args); return { count: 1 }; },
      },
    };
    const svc: any = new TripRemindersService(
      prisma,
      { notifyMany: async (ids: string[], payload: any) => notified.push({ ids, payload }) } as any,
      { sendRaw: async () => undefined } as any,
      { usersWithPermissions: async () => ['a1'] } as any,
    );
    const res = await svc.serviceDueNudge();
    assert.strictEqual(res.sent, 1, 'the recently nudged vehicle waits a week');
    assert.ok(notified.length === 1 && notified[0].payload.title.includes('YGN-1234'));
    assert.ok(notified[0].payload.body.includes('5,500 km'));
    assert.deepStrictEqual(stamped[0].where.id.in, ['v1']);
  });

  await test('shiftHandoverDigest: today\'s distance is reported per vehicle (shared ride once)', async () => {
    const odo = (plate: string, a: number, b: number, group: string | null) => ({
      startOdoKm: a, endOdoKm: b,
      vehicle: { vehicleNo: plate },
      carRequest: { sharedTripId: group },
    });
    const prisma: any = {
      carAssignment: { findMany: async (args: any) => (args?.where?.endOdoAt ? [odo('YGN-1234', 1000, 1040, null), odo('YGN-1234', 2000, 2020, 'g1'), odo('YGN-1234', 2000, 2020, 'g1')] : []) },
      carRequest: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
      user: { findMany: async () => [{ telegramChatId: '777' }] },
    };
    const sent: string[] = [];
    const telegram: any = { sendRaw: async (_chat: string, text: string) => { sent.push(text); } };
    const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, telegram, { usersWithPermissions: async () => ['a1'] } as any);
    await svc.shiftHandoverDigest();
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].includes("Today's distance"), 'the digest carries the day\'s distance');
    assert.ok(sent[0].includes('60 km'), '40 + 20 shared counted once');
    assert.ok(sent[0].includes('YGN-1234'));
  });


  await test('vehicleUsageTrend: six months of distance per vehicle, fuel per km, and the flag', async () => {
    const row = (id: string, plate: string, kmStart: number, kmEnd: number, at: string) => ({
      vehicleId: id, startOdoKm: kmStart, endOdoKm: kmEnd, endOdoAt: new Date(at),
      vehicle: { vehicleNo: plate, brandModel: null }, carRequest: { sharedTripId: null },
    });
    const { svc } = build({
      usageRows: [
        row('v1', 'YGN-1234', 1000, 1100, '2026-10-12T03:00:00Z'),
        row('v1', 'YGN-1234', 1100, 1200, '2026-11-03T03:00:00Z'),
        row('v2', 'YGN-5678', 500, 600, '2026-11-04T03:00:00Z'),
      ],
      fuelRows: [
        { vehicleId: 'v1', amount: 400000, expenseDate: new Date('2026-11-05T03:00:00Z') },
        { vehicleId: 'v2', amount: 30000, expenseDate: new Date('2026-11-06T03:00:00Z') },
      ],
    });
    const res = await svc.vehicleUsageTrend('2026-11', 6);
    assert.deepStrictEqual(res.months, ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
    const v1 = res.vehicles.find((v: any) => v.vehicleId === 'v1');
    assert.strictEqual(v1.series.length, 6);
    assert.strictEqual(v1.series[4].totalKm, 100, 'October distance');
    assert.strictEqual(v1.series[5].totalKm, 100, 'November distance');
    assert.strictEqual(v1.series[5].fuelPerKm, 4000, '400,000 MMK over 100 km');
    assert.strictEqual(v1.totalKm, 200);
    assert.strictEqual(v1.flagged, true, '4,000 vs fleet 1,433 MMK/km');
    const v2 = res.vehicles.find((v: any) => v.vehicleId === 'v2');
    assert.strictEqual(v2.flagged, false);
    assert.strictEqual(Math.round(res.fleetFuelPerKm), 1433, '430,000 MMK over 300 km');
    assert.strictEqual(res.vehicles[0].vehicleNo, 'YGN-1234', 'sorted by plate');
  });

  await test('weeklyUsageDigest: weekly km + fuel per vehicle, flags the expensive one', async () => {
    const prisma: any = {
      carAssignment: {
        findMany: async () => [
          { startOdoKm: 1000, endOdoKm: 1100, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: null } },
          { startOdoKm: 500, endOdoKm: 600, vehicle: { id: 'v2', vehicleNo: 'YGN-5678' }, carRequest: { sharedTripId: null } },
        ],
      },
      carExpense: {
        findMany: async () => [
          { vehicleId: 'v1', amount: 400000 },
          { vehicleId: 'v2', amount: 30000 },
        ],
      },
      user: { findMany: async () => [{ telegramChatId: '777' }] },
      carRequest: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
    };
    const sent: string[] = [];
    const telegram: any = { sendRaw: async (_c: string, text: string) => { sent.push(text); } };
    const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, telegram, { usersWithPermissions: async () => ['a1'] } as any);
    const res = await svc.weeklyUsageDigest();
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].includes('Weekly fleet usage'));
    assert.ok(sent[0].includes('200 km'), '100 + 100 km driven');
    assert.ok(sent[0].includes('YGN-1234') && sent[0].includes('YGN-5678'));
    assert.ok(sent[0].includes('⚠️ high'), 'the 4,000 MMK/km vehicle is flagged');
    assert.strictEqual((sent[0].match(/⚠️ high/g) ?? []).length, 1, 'only the outlier is flagged');
    assert.strictEqual(res.sent, 1, 'the send-now button reports how many admins got it');
    assert.strictEqual(res.flagged, 1);
    assert.strictEqual(res.totalKm, 200);
  });

  await test('captureOdometer: the accepted reading moves the vehicle odometer forward', async () => {
    const { svc, vehicleUpdates } = build({
      row: assignment({
        startOdoKm: 45210,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        vehicle: { id: VEHICLE_ID, vehicleNo: 'YGN-1234', currentMileage: 45200 },
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 45268 }, undefined, ACTOR);
    assert.deepStrictEqual(vehicleUpdates, [{ where: { id: VEHICLE_ID }, data: { currentMileage: 45268 } }], 'the car carries the newest reading');
  });

  await test('captureOdometer: a lower correction never rolls the vehicle odometer back', async () => {
    const { svc, vehicleUpdates } = build({
      row: assignment({
        startOdoKm: 900000,
        startOdoPhoto: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg',
        endOdoPhoto: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg',
        vehicle: { id: VEHICLE_ID, vehicleNo: 'YGN-1234', currentMileage: 900500 },
      }),
    });
    await svc.captureOdometer(ASSIGNMENT_ID, { stage: 'BACK', km: 900100 }, undefined, ACTOR);
    assert.deepStrictEqual(vehicleUpdates, [], 'the fleet number only moves forward');
  });

  await test('vehicleUsage: buckets by the trip date and reports each vehicle\'s gap', async () => {
    let where: any = null;
    const prisma: any = {
      carAssignment: {
        findMany: async (args: any) => {
          where = args?.where ?? where;
          return [
            {
              id: 'a1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
              startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-12-01T01:00:00Z'),
              startOdoPhoto: 'p1.jpg', endOdoPhoto: 'p2.jpg',
              driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: null, currentMileage: 1040 },
              request: { docNumber: 'CAR-202611-0001' },
              carRequest: { destination: 'Mandalay', startDate: new Date('2026-11-02T01:00:00Z') },
            },
            {
              id: 'a2', vehicleId: 'v1', startOdoKm: 1040, endOdoKm: null,
              startOdoAt: new Date('2026-11-05T01:00:00Z'), endOdoAt: null,
              startOdoPhoto: null, endOdoPhoto: null,
              driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: null, currentMileage: 1040 },
              request: { docNumber: 'CAR-202611-0002' },
              carRequest: { destination: 'Bago', startDate: new Date('2026-11-05T01:00:00Z') },
            },
          ];
        },
      },
      carExpense: { findMany: async () => [] },
      ferryTrip: { findMany: async () => [] },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const res = await svc.vehicleUsage('2026-11');
    const first = where?.OR?.[0]?.carRequest?.startDate;
    assert.ok(first?.gte instanceof Date && first?.lt instanceof Date, 'the month filter is the trip start date');
    assert.strictEqual(res.grandTotalKm, 40);
    assert.strictEqual(res.pendingCount, 1);
    assert.strictEqual(res.vehicles[0].pendingCount, 1, 'the card says the vehicle is short by one trip');
  });

  await test('vehicleUsageTrend: a reading keyed later still counts in its trip month', async () => {
    const prisma: any = {
      carAssignment: {
        findMany: async () => [
          {
            vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1100,
            endOdoAt: new Date('2026-12-03T03:00:00Z'),
            vehicle: { vehicleNo: 'YGN-1234', brandModel: null },
            carRequest: { sharedTripId: null, startDate: new Date('2026-11-20T03:00:00Z') },
          },
        ],
      },
      carExpense: { findMany: async () => [] },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const res = await svc.vehicleUsageTrend('2026-11', 3);
    assert.deepStrictEqual(res.months, ['2026-09', '2026-10', '2026-11']);
    assert.strictEqual(res.vehicles[0].series[2].totalKm, 100, 'keyed in December, driven in November');
    assert.strictEqual(res.vehicles[0].series[2].totalKm, 100);
  });

  await test('odometerMissingNudge: only the last fortnight, never a closed request', async () => {
    let where: any = null;
    const prisma: any = { carAssignment: { findMany: async (args: any) => { where = args.where; return []; } } };
    const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, {} as any, { usersWithPermissions: async () => [] } as any);
    await svc.odometerMissingNudge();
    const recency = where.AND[0].OR[0].driverArrivedAt;
    assert.ok(recency.gte instanceof Date && recency.lt instanceof Date, 'a bounded age window');
    assert.ok((Date.now() - recency.gte.getTime()) / 86400000 > 13.9, 'two weeks back, not forever');
    assert.deepStrictEqual(where.AND[2].request.status.notIn, ['CANCELLED', 'REJECTED', 'DRAFT'], 'a closed trip is not chased');
  });


  await test('vehicleUsage + trend: a closed ferry run counts once in the month, same km in both', async () => {
    const ferryRow = {
      id: 'f1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1120,
      startedAt: new Date('2026-11-10T03:00:00Z'), endedAt: new Date('2026-11-10T05:00:00Z'),
      driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: null, currentMileage: 1120, serviceIntervalKm: null, lastServiceKm: null },
    };
    const assignmentRow = {
      id: 'a1', vehicleId: 'v1', startOdoKm: 900, endOdoKm: 940,
      startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T03:00:00Z'),
      startOdoPhoto: 'p1.jpg', endOdoPhoto: 'p2.jpg',
      driver: { name: 'U Aung' }, vehicle: { vehicleNo: 'YGN-1234', brandModel: null, currentMileage: 1120, serviceIntervalKm: null, lastServiceKm: null },
      request: { id: 'r1', docNumber: 'CAR-202611-0001' },
      carRequest: { destination: 'Mandalay', startDate: new Date('2026-11-02T01:00:00Z'), sharedTripId: null },
    };
    let ferryWhere: any = null;
    const prisma: any = {
      carAssignment: { findMany: async () => [assignmentRow] },
      carExpense: { findMany: async () => [] },
      ferryTrip: { findMany: async (args: any) => { ferryWhere = args?.where ?? ferryWhere; return [ferryRow]; } },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const usage = await svc.vehicleUsage('2026-11');
    const v = usage.vehicles.find((x: any) => x.vehicleId === 'v1');
    assert.strictEqual(v.totalKm, 160, '40 km car trip + 120 km ferry');
    assert.strictEqual(v.ferryKm, 120);
    assert.strictEqual(v.ferryTripCount, 1);
    assert.strictEqual(v.tripCount, 2, 'ferry trip counts as one trip');
    assert.strictEqual(v.ferryTrips.length, 1);
    assert.strictEqual(v.ferryTrips[0].usageKm, 120);
    const trend = await svc.vehicleUsageTrend('2026-11', 3);
    const tv = trend.vehicles.find((x: any) => x.vehicleId === 'v1');
    assert.strictEqual(tv.series[2].totalKm, 160, 'the trend shows the same 160 km for the month');
    assert.strictEqual(tv.totalKm, 160);
    assert.strictEqual(ferryWhere?.status, 'CLOSED', 'trend reads only closed ferry runs');
  });

  await test('weeklyUsageDigest: closed ferry km joins the weekly total, open runs do not', async () => {
    let ferryWhere: any = null;
    const prisma: any = {
      carAssignment: {
        findMany: async () => [
          { startOdoKm: 1000, endOdoKm: 1100, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: null } },
        ],
      },
      ferryTrip: {
        findMany: async (args: any) => {
          ferryWhere = args?.where ?? ferryWhere;
          return [
            { vehicleId: 'v2', startOdoKm: 5000, endOdoKm: 5120, vehicle: { vehicleNo: 'YGN-9012' } },
          ];
        },
      },
      carExpense: { findMany: async () => [] },
      user: { findMany: async () => [{ telegramChatId: '777' }] },
    };
    const sent: string[] = [];
    const telegram: any = { sendRaw: async (_c: string, text: string) => { sent.push(text); } };
    const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, telegram, { usersWithPermissions: async () => ['a1'] } as any);
    const res = await svc.weeklyUsageDigest();
    assert.strictEqual(ferryWhere?.status, 'CLOSED', 'only closed ferry runs are read');
    assert.ok(ferryWhere?.endedAt?.gte instanceof Date && ferryWhere?.endedAt?.lt instanceof Date, 'ferry runs are bucketed by their return time');
    assert.strictEqual(res.totalKm, 220, '100 km car trip + 120 km ferry');
    assert.ok(sent[0].includes('220 km'));
    const ferryLine = sent[0].split('\n').find((l) => l.includes('YGN-9012'));
    assert.ok(ferryLine && ferryLine.includes('120 km'), 'the ferry car shows its 120 km');
  });

  await test('requesterUsage: per-requester counts, all time, paged, shared ride counted once', async () => {
    const reqRows = [
      {
        id: 'r1', status: 'COMPLETED', startDate: new Date('2026-01-02T01:00:00Z'), sharedTripId: 'g1',
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
        assignment: { vehicleId: 'v1', startOdoKm: 100, endOdoKm: 140 },
      },
      {
        id: 'r2', status: 'APPROVED', startDate: new Date('2026-01-03T01:00:00Z'), sharedTripId: 'g1',
        request: { requesterId: 'u2', requester: { fullName: 'Daw Mya', username: 'mya' }, department: null },
        assignment: { vehicleId: 'v1', startOdoKm: 100, endOdoKm: 140 },
      },
      {
        id: 'r3', status: 'CLOSED', startDate: new Date('2026-02-01T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
        assignment: { vehicleId: 'v2', startOdoKm: 500, endOdoKm: 560 },
      },
      {
        id: 'r4', status: 'REJECTED', startDate: new Date('2026-02-05T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u3', requester: { fullName: 'Ko Zaw', username: 'zaw' }, department: null },
        assignment: null,
      },
    ];
    const prisma: any = {
      carRequest: {
        findMany: async () => reqRows,
        aggregate: async () => ({ _count: { _all: reqRows.length }, _max: { updatedAt: null } }),
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 0 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: null, endOdoKm: null } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const all = await svc.requesterUsage(1, 10);
    assert.strictEqual(all.total, 3);
    assert.strictEqual(all.requesters[0].requesterId, 'u1', 'sorted by distance');
    const aung = all.requesters.find((r: any) => r.requesterId === 'u1');
    assert.deepStrictEqual([aung.requested, aung.approved, aung.completed], [2, 2, 2]);
    assert.strictEqual(aung.vehicles, 2, 'two different cars used');
    assert.strictEqual(aung.trips, 2);
    assert.strictEqual(aung.km, 100, '40 km shared ride + 60 km own trip');
    const mya = all.requesters.find((r: any) => r.requesterId === 'u2');
    assert.strictEqual(mya.requested, 1);
    assert.strictEqual(mya.approved, 1);
    assert.strictEqual(mya.completed, 0);
    assert.strictEqual(mya.km, 0, 'the shared ride is counted on its first booking only');
    const zaw = all.requesters.find((r: any) => r.requesterId === 'u3');
    assert.deepStrictEqual([zaw.requested, zaw.approved, zaw.completed, zaw.km], [1, 0, 0, 0], 'a rejected request with no trip');
    const p2 = await svc.requesterUsage(2, 2);
    assert.strictEqual(p2.totalPages, 2);
    assert.strictEqual(p2.page, 2);
    assert.strictEqual(p2.requesters.length, 1);
    const csv = await svc.requesterUsageCsv();
    assert.strictEqual(csv.filename, 'requester-usage.csv');
    assert.ok(csv.csv.includes('Requester') && csv.csv.includes('U Aung') && csv.csv.includes('TOTAL'));
  });

  await test('requesterUsage + CSV: skips a negative-distance leg (end below start)', async () => {
    const reqRows = [
      {
        id: 'n1', status: 'COMPLETED', startDate: new Date('2026-12-02T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
        assignment: { vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040 },
      },
      {
        id: 'n2', status: 'COMPLETED', startDate: new Date('2026-12-14T05:02:00Z'), sharedTripId: null,
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
        assignment: { vehicleId: 'v1', startOdoKm: 167733, endOdoKm: 167700 },
      },
    ];
    const prisma: any = {
      carRequest: {
        findMany: async () => reqRows,
        aggregate: async () => ({ _count: { _all: reqRows.length }, _max: { updatedAt: null } }),
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 0 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: null, endOdoKm: null } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const all = await svc.requesterUsage(1, 20);
    const u1 = all.requesters.find((r: any) => r.requesterId === 'u1');
    assert.strictEqual(u1.km, 40, 'invalid -33 km is excluded, not subtracted');
    assert.strictEqual(u1.trips, 1, 'invalid row is not counted as a trip');
    assert.strictEqual(all.totals.km, 40);
    const lines = (await svc.requesterUsageCsv()).csv.split('\r\n');
    const myRow = lines.find((l: string) => l.startsWith('U Aung,'));
    assert.ok(myRow && myRow.endsWith(',40'), 'CSV requester distance is 40, not 7');
    const totalRow = lines.find((l: string) => l.startsWith('TOTAL,'));
    assert.ok(totalRow && totalRow.endsWith(',40'), 'CSV TOTAL distance is 40, not 7');
  });

  await test('requesterUsage: shared ride counted on the first booking with full odometer readings', async () => {
    const reqRows = [
      {
        id: 's1', status: 'APPROVED', startDate: new Date('2026-03-01T01:00:00Z'), sharedTripId: 'g2',
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: null },
        assignment: null,
      },
      {
        id: 's2', status: 'COMPLETED', startDate: new Date('2026-03-02T01:00:00Z'), sharedTripId: 'g2',
        request: { requesterId: 'u2', requester: { fullName: 'Daw Mya', username: 'mya' }, department: null },
        assignment: { vehicleId: 'v1', startOdoKm: 200, endOdoKm: 260 },
      },
      {
        id: 's3', status: 'APPROVED', startDate: new Date('2026-03-03T01:00:00Z'), sharedTripId: 'g2',
        request: { requesterId: 'u3', requester: { fullName: 'Ko Zaw', username: 'zaw' }, department: null },
        assignment: { vehicleId: 'v1', startOdoKm: 200, endOdoKm: 260 },
      },
      {
        id: 's4', status: 'IN_PROGRESS', startDate: new Date('2026-03-04T01:00:00Z'), sharedTripId: 'g3',
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: null },
        assignment: { vehicleId: 'v2', startOdoKm: 300, endOdoKm: null },
      },
      {
        id: 's5', status: 'COMPLETED', startDate: new Date('2026-03-05T01:00:00Z'), sharedTripId: 'g3',
        request: { requesterId: 'u4', requester: { fullName: 'Ma Hla', username: 'hla' }, department: null },
        assignment: { vehicleId: 'v2', startOdoKm: 300, endOdoKm: 330 },
      },
    ];
    const prisma: any = {
      carRequest: {
        findMany: async () => reqRows,
        aggregate: async () => ({ _count: { _all: reqRows.length }, _max: { updatedAt: null } }),
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 0 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: null, endOdoKm: null } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const all = await svc.requesterUsage(1, 10);
    const byId = (id: string) => all.requesters.find((r: any) => r.requesterId === id);
    const u1 = byId('u1');
    assert.strictEqual(u1.requested, 2, 'both of U Aung requests are counted');
    assert.strictEqual(u1.km, 0, 'a booking with no readings adds no distance');
    assert.strictEqual(u1.trips, 0);
    assert.strictEqual(u1.vehicles, 0);
    const u2 = byId('u2');
    assert.strictEqual(u2.km, 60, 'the first booking with full readings adds the distance');
    assert.strictEqual(u2.trips, 1);
    assert.strictEqual(u2.vehicles, 1);
    const u3 = byId('u3');
    assert.strictEqual(u3.km, 0, 'a later booking of the same shared ride does not add it again');
    assert.strictEqual(u3.trips, 0);
    assert.strictEqual(u3.vehicles, 0);
    const u4 = byId('u4');
    assert.strictEqual(u4.km, 30, 'a partial start-only reading does not hide the next booking');
    assert.strictEqual(u4.trips, 1);
    assert.strictEqual(u4.vehicles, 1);
    assert.strictEqual(all.totals.km, 90, 'shared rides counted once each');
    assert.strictEqual(all.totals.trips, 2);
  });

  await test('requesterUsage: sort tie-break by requesterId and CSV formula guard', async () => {
    const mk = (id: string, uid: string, name: string, username: string, date: string, odo: any) => ({
      id, status: odo ? 'COMPLETED' : 'REJECTED', startDate: new Date(date), sharedTripId: null,
      request: { requesterId: uid, requester: { fullName: name, username }, department: null },
      assignment: odo,
    });
    const reqRows = [
      mk('t1', 'u9', 'Same Name', 'same9', '2026-04-01T01:00:00Z', null),
      mk('t2', 'u1', 'Same Name', 'same1', '2026-04-02T01:00:00Z', null),
      mk('t3', 'uf', '=SUM(A1)', 'plus1', '2026-04-03T01:00:00Z', { vehicleId: 'v1', startOdoKm: 10, endOdoKm: 20 }),
      mk('t4', 'up', '+cmd', 'plus2', '2026-04-04T01:00:00Z', { vehicleId: 'v2', startOdoKm: 10, endOdoKm: 20 }),
      mk('t5', 'um', '-1', 'minus', '2026-04-05T01:00:00Z', { vehicleId: 'v3', startOdoKm: 10, endOdoKm: 20 }),
      mk('t6', 'ua', '@at', 'at', '2026-04-06T01:00:00Z', { vehicleId: 'v4', startOdoKm: 10, endOdoKm: 20 }),
    ];
    const prisma: any = {
      carRequest: {
        findMany: async () => reqRows,
        aggregate: async () => ({ _count: { _all: reqRows.length }, _max: { updatedAt: null } }),
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 0 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: null, endOdoKm: null } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const all = await svc.requesterUsage(1, 20);
    const ids = all.requesters.map((r: any) => r.requesterId);
    assert.ok(ids.indexOf('u1') < ids.indexOf('u9'), 'equal distance, requested and name sorts by requesterId');
    assert.deepStrictEqual(ids.slice(-2), ['u1', 'u9'], 'tie-break is the last sort key');
    const csv = await svc.requesterUsageCsv();
    const lines = csv.csv.split('\r\n');
    assert.ok(lines.some((l: string) => l.startsWith("'=SUM(A1),")), 'leading = is escaped');
    assert.ok(lines.some((l: string) => l.startsWith("'+cmd,")), 'leading + is escaped');
    assert.ok(lines.some((l: string) => l.startsWith("'-1,")), 'leading - is escaped');
    assert.ok(lines.some((l: string) => l.startsWith("'@at,")), 'leading @ is escaped');
    assert.ok(lines.some((l: string) => l.startsWith('Same Name,')), 'a normal name is not changed');
  });

  await test('requesterUsage: caches pages and CSV, refreshes on data change and TTL', async () => {
    const reqRows = [
      {
        id: 'c1', status: 'APPROVED', startDate: new Date('2026-01-01T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: null },
        assignment: { vehicleId: 'v1', startOdoKm: 100, endOdoKm: 130 },
      },
    ];
    let finds = 0;
    let aggs = 0;
    let stamp: Date | null = new Date('2026-01-01T02:00:00Z');
    const prisma: any = {
      carRequest: {
        findMany: async () => { finds += 1; return reqRows.map((r) => ({ ...r })); },
        aggregate: async () => { aggs += 1; return { _count: { _all: reqRows.length }, _max: { updatedAt: stamp } }; },
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 1 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: 100, endOdoKm: 130 } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const p1 = await svc.requesterUsage(1, 1);
      await svc.requesterUsage(2, 1);
      await svc.requesterUsageCsv();
      assert.strictEqual(finds, 1, 'a page flip and CSV export reuse the cached rows');
      assert.strictEqual(aggs, 3, 'each call only checks the cheap data version');
      assert.strictEqual(p1.totals.km, 30);
      assert.strictEqual(p1.totals.completed, 0);

      stamp = new Date('2026-01-01T03:00:00Z');
      reqRows[0].status = 'COMPLETED';
      const p2 = await svc.requesterUsage(1, 1);
      assert.strictEqual(finds, 2, 'a changed data version reads fresh rows');
      assert.strictEqual(p2.totals.completed, 1);

      reqRows[0].request.requester.fullName = 'U Aung Updated';
      offset = 46_000;
      const p3 = await svc.requesterUsage(1, 1);
      assert.strictEqual(finds, 3, 'the cache expires after 45 s even without a version change');
      assert.strictEqual(p3.requesters[0].name, 'U Aung Updated', 'the TTL covers name and department edits');
    } finally {
      Date.now = realNow;
    }
  });

  await test('csvEsc: one shared helper quotes and guards every cell', async () => {
    assert.strictEqual(csvEsc(null), '', 'null becomes an empty cell');
    assert.strictEqual(csvEsc(undefined), '', 'undefined becomes an empty cell');
    assert.strictEqual(csvEsc(40), '40', 'numbers are not changed');
    assert.strictEqual(csvEsc('YGN-1234'), 'YGN-1234', 'plain text is not changed');
    const q = String.fromCharCode(34);
    assert.strictEqual(csvEsc('Bago, ' + q + 'East' + q), q + 'Bago, ' + q + q + 'East' + q + q + q, 'comma and quotes are quoted');
    assert.strictEqual(csvEsc('line1\nline2'), '"line1\nline2"', 'a line break is quoted');
    for (const ch of ['=', '+', '-', '@']) {
      assert.strictEqual(csvEsc(`${ch}1`), `'${ch}1`, `leading ${ch} gets a single quote`);
      assert.strictEqual(csvEsc(`  ${ch}1`), `'  ${ch}1`, `spaces before ${ch} still get a single quote`);
      assert.strictEqual(csvEsc(`\t${ch}1`), `'\t${ch}1`, `a tab before ${ch} still gets a single quote`);
    }
    assert.strictEqual(csvEsc(' =SUM(1,2)'), '\"' + "' =SUM(1,2)" + '\"', 'guarded text with a comma is also quoted');
    assert.strictEqual(csvEsc(' Sales'), ' Sales', 'a leading space alone is not changed');
  });

  await test('csvEsc: space or tab before = + - @ is still escaped', async () => {
    const reqRows = [
      {
        id: 'p1', status: 'REJECTED', startDate: new Date('2026-05-01T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u1', requester: { fullName: ' =SUM(A1)', username: '\t+cmd' }, department: { name: ' Sales' } },
        assignment: null,
      },
      {
        id: 'p2', status: 'REJECTED', startDate: new Date('2026-05-02T01:00:00Z'), sharedTripId: null,
        request: { requesterId: 'u2', requester: { fullName: ' -1', username: ' @at' }, department: { name: ' =dept' } },
        assignment: null,
      },
    ];
    const prisma: any = {
      carRequest: {
        findMany: async () => reqRows,
        aggregate: async () => ({ _count: { _all: reqRows.length }, _max: { updatedAt: null } }),
      },
      carAssignment: {
        aggregate: async () => ({ _count: { _all: 0 }, _max: { startOdoAt: null, endOdoAt: null }, _sum: { startOdoKm: null, endOdoKm: null } }),
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
    const reqCsv = (await svc.requesterUsageCsv()).csv;
    assert.ok(reqCsv.includes("' =SUM(A1),"), 'space then = is escaped');
    assert.ok(reqCsv.includes("'\t+cmd,"), 'tab then + is escaped');
    assert.ok(reqCsv.includes("' -1,"), 'space then - is escaped');
    assert.ok(reqCsv.includes(",' @at,"), 'space then @ is escaped');
    assert.ok(reqCsv.includes(",' =dept,"), 'space then = in a third column is escaped');
    assert.ok(reqCsv.includes(', Sales,'), 'a space without a formula character is not changed');

    const { svc: vsvc } = build({
      usageRows: [
        {
          id: 'f1', vehicleId: 'v1', startOdoKm: 1000, endOdoKm: 1040,
          startOdoAt: new Date('2026-05-02T01:00:00Z'), endOdoAt: new Date('2026-05-02T09:00:00Z'),
          startOdoPhoto: null, endOdoPhoto: null,
          driver: { name: ' @cmd' }, vehicle: { vehicleNo: '\t+veh', brandModel: ' -model' },
          request: { docNumber: ' =1+1' }, carRequest: { destination: '\t=SUM(1,2)', startDate: new Date('2026-05-01T18:00:00Z') },
        },
      ],
    });
    const vehCsv = (await vsvc.vehicleUsageCsv('2026-05')).csv;
    assert.ok(vehCsv.includes("'\t+veh,"), 'tab then + in the vehicle column is escaped');
    assert.ok(vehCsv.includes(",' -model,"), 'space then - in the model column is escaped');
    assert.ok(vehCsv.includes("' =1+1,"), 'space then = in the doc column is escaped');
    assert.ok(vehCsv.includes(",' @cmd,"), 'space then @ in the driver column is escaped');
    assert.ok(vehCsv.includes('"\'\t=SUM(1,2)"'), 'tab then = with a comma is quoted and escaped');
  });

  await test('Phase 7 vehicleUsage + trend (leg mode): reads ACTIVE leg odometer and skips released/cancelled legs', async () => {
    const prev = process.env.CAR_LEG_MODEL;
    process.env.CAR_LEG_MODEL = '1';
    try {
      const req = (id: string, doc: string, sharedTripId: string | null) => ({
        id, docNumber: doc, destination: 'Bago', startDate: new Date('2026-11-02T01:00:00Z'), sharedTripId,
      });
      const leg = (id: string, requestId: string, doc: string, s: number, e: number, opts: any = {}) => ({
        id, assignmentId: 'asg-1', requestId, vehicleId: 'v1', status: 'COMPLETED',
        startOdoKm: s, endOdoKm: e,
        startOdoAt: new Date('2026-11-02T01:00:00Z'), endOdoAt: new Date('2026-11-02T09:00:00Z'),
        startOdoPhoto: 'p1.jpg', endOdoPhoto: 'p2.jpg', driver: { name: 'U Aung' },
        vehicle: { vehicleNo: 'YGN-1234', brandModel: 'Hilux', currentMileage: 1100 },
        request: { id: requestId, docNumber: doc },
        carRequest: req(requestId, doc, opts.sharedTripId ?? null),
      });
      const legs = [
        leg('l1', 'r1', 'CAR-1', 1000, 1040, { sharedTripId: 'g1' }),
        leg('l2', 'r1', 'CAR-1', 1040, 1100, { sharedTripId: 'g1' }),
        leg('l3', 'r2', 'CAR-2', 1000, 1100, { sharedTripId: 'g1' }),
      ];
      const calls: any[] = [];
      const prisma: any = {
        carTripLeg: {
          findMany: async (args: any) => {
            calls.push(args);
            return legs;
          },
          aggregate: async () => ({ _count: { _all: 3 }, _max: { startOdoAt: null, endOdoAt: null, updatedAt: null }, _sum: { startOdoKm: 3040, endOdoKm: 3240 } }),
        },
        carAssignment: { findMany: async () => { throw new Error('leg mode must not read car_assignments'); } },
        carExpense: { findMany: async () => [] },
        ferryTrip: { findMany: async () => [] },
      };
      const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
      const usage = await svc.vehicleUsage('2026-11');
      assert.strictEqual(calls[0]?.where?.odoStatus, 'ACTIVE', 'leg query counts only ACTIVE odometer legs');
      assert.strictEqual(usage.grandTotalKm, 100, 'both sequential legs of the owning booking count; shared partner is skipped');
      assert.strictEqual(usage.tripCount, 2, 'two legs counted as two trips');
      assert.strictEqual(usage.pendingCount, 0);
      const v = usage.vehicles[0];
      assert.strictEqual(v.trips.length, 3, 'all active legs are listed');
      assert.strictEqual(v.trips[0].assignmentId, 'asg-1');
      const trend = await svc.vehicleUsageTrend('2026-11', 3);
      const tv = trend.vehicles.find((x: any) => x.vehicleId === 'v1');
      assert.strictEqual(tv.series[2].totalKm, 100, 'trend reads the same active leg odometer');
    } finally {
      if (prev === undefined) delete process.env.CAR_LEG_MODEL; else process.env.CAR_LEG_MODEL = prev;
    }
  });

  await test('Phase 7 requesterUsage (leg mode): sums active legs per booking, shared partner counted once', async () => {
    const prev = process.env.CAR_LEG_MODEL;
    process.env.CAR_LEG_MODEL = '1';
    try {
      const rows = [
        {
          id: 'r1', status: 'COMPLETED', startDate: new Date('2026-01-02T01:00:00Z'), sharedTripId: 'g1',
          request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
          tripLegs: [
            { vehicleId: 'v1', startOdoKm: 100, endOdoKm: 140 },
            { vehicleId: 'v2', startOdoKm: 140, endOdoKm: 180 },
          ],
        },
        {
          id: 'r2', status: 'APPROVED', startDate: new Date('2026-01-03T01:00:00Z'), sharedTripId: 'g1',
          request: { requesterId: 'u2', requester: { fullName: 'Daw Mya', username: 'mya' }, department: null },
          tripLegs: [{ vehicleId: 'v1', startOdoKm: 100, endOdoKm: 180 }],
        },
        {
          id: 'r3', status: 'CLOSED', startDate: new Date('2026-02-01T01:00:00Z'), sharedTripId: null,
          request: { requesterId: 'u1', requester: { fullName: 'U Aung', username: 'aung' }, department: { name: 'Sales' } },
          tripLegs: [{ vehicleId: 'v3', startOdoKm: 500, endOdoKm: 560 }],
        },
      ];
      const selects: any[] = [];
      const prisma: any = {
        carRequest: {
          findMany: async (args: any) => {
            selects.push(args?.select);
            return rows;
          },
          aggregate: async () => ({ _count: { _all: rows.length }, _max: { updatedAt: null } }),
        },
        carTripLeg: {
          aggregate: async () => ({ _count: { _all: 4 }, _max: { startOdoAt: null, endOdoAt: null, updatedAt: null }, _sum: { startOdoKm: 840, endOdoKm: 1040 } }),
        },
        carAssignment: { aggregate: async () => { throw new Error('leg mode must not read car_assignments'); } },
      };
      const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, { log: async () => undefined }, {} as any, {} as any, { publish: () => undefined } as any);
      const all = await svc.requesterUsage(1, 10);
      assert.ok(selects[0]?.tripLegs && !selects[0]?.assignment, 'leg mode selects tripLegs, not the assignment projection');
      const aung = all.requesters.find((r: any) => r.requesterId === 'u1');
      assert.strictEqual(aung.km, 140, '80 km from two sequential legs + 60 km own trip');
      assert.strictEqual(aung.trips, 3, 'each active leg is a trip');
      assert.strictEqual(aung.vehicles, 3, 'three distinct vehicles');
      const mya = all.requesters.find((r: any) => r.requesterId === 'u2');
      assert.strictEqual(mya.requested, 1);
      assert.strictEqual(mya.km, 0, 'shared partner adds no distance');
      assert.strictEqual(mya.trips, 0);
      assert.strictEqual(all.totals.km, 140);
    } finally {
      if (prev === undefined) delete process.env.CAR_LEG_MODEL; else process.env.CAR_LEG_MODEL = prev;
    }
  });

  await test('Phase 7 weeklyUsageDigest (leg mode): sums active legs per booking, shared partner skipped', async () => {
    const prev = process.env.CAR_LEG_MODEL;
    process.env.CAR_LEG_MODEL = '1';
    try {
      const calls: any[] = [];
      const legs = [
        { id: 'l1', requestId: 'r1', startOdoKm: 1000, endOdoKm: 1050, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
        { id: 'l2', requestId: 'r1', startOdoKm: 1050, endOdoKm: 1080, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
        { id: 'l3', requestId: 'r2', startOdoKm: 1000, endOdoKm: 1080, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
      ];
      const prisma: any = {
        carTripLeg: { findMany: async (args: any) => { calls.push(args); return legs; } },
        carAssignment: { findMany: async () => { throw new Error('leg mode must not read car_assignments'); } },
        carExpense: { findMany: async () => [] },
        ferryTrip: { findMany: async () => [] },
        user: { findMany: async () => [{ telegramChatId: '777' }] },
      };
      const sent: string[] = [];
      const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, { sendRaw: async (_c: string, text: string) => { sent.push(text); } } as any, { usersWithPermissions: async () => ['a1'] } as any);
      const res = await svc.weeklyUsageDigest();
      assert.strictEqual(calls[0]?.where?.odoStatus, 'ACTIVE', 'leg query counts only ACTIVE odometer legs');
      assert.strictEqual(res.totalKm, 80, 'both sequential legs of the owning booking count; shared partner is skipped');
      assert.strictEqual(sent.length, 1);
      assert.ok(sent[0].includes('80 km'));
    } finally {
      if (prev === undefined) delete process.env.CAR_LEG_MODEL; else process.env.CAR_LEG_MODEL = prev;
    }
  });

  await test('Phase 7 shiftHandoverDigest (leg mode): today\'s distance sums active legs, shared partner skipped', async () => {
    const prev = process.env.CAR_LEG_MODEL;
    process.env.CAR_LEG_MODEL = '1';
    try {
      const calls: any[] = [];
      const legs = [
        { id: 'l1', requestId: 'r1', startOdoKm: 1000, endOdoKm: 1040, vehicle: { vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
        { id: 'l2', requestId: 'r1', startOdoKm: 1040, endOdoKm: 1060, vehicle: { vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
        { id: 'l3', requestId: 'r2', startOdoKm: 1000, endOdoKm: 1060, vehicle: { vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: 'g1' } },
      ];
      const prisma: any = {
        carAssignment: { findMany: async (args: any) => { if (args?.where?.endOdoAt) throw new Error('leg mode must not read car_assignments for distance'); return []; } },
        carTripLeg: { findMany: async (args: any) => { calls.push(args); return legs; } },
        carRequest: { findMany: async () => [] },
        vehicleUnavailability: { findMany: async () => [] },
        user: { findMany: async () => [{ telegramChatId: '777' }] },
      };
      const sent: string[] = [];
      const svc: any = new TripRemindersService(prisma, { notifyMany: async () => undefined } as any, { sendRaw: async (_c: string, text: string) => { sent.push(text); } } as any, { usersWithPermissions: async () => ['a1'] } as any);
      await svc.shiftHandoverDigest();
      assert.ok(calls.some((c: any) => c?.where?.odoStatus === 'ACTIVE'), 'leg query counts only ACTIVE odometer legs');
      assert.strictEqual(sent.length, 1);
      assert.ok(sent[0].includes('60 km'), '40 + 20 sequential legs; shared partner skipped');
    } finally {
      if (prev === undefined) delete process.env.CAR_LEG_MODEL; else process.env.CAR_LEG_MODEL = prev;
    }
  });

  await test('Phase 7 driverMisses (leg mode): counts each active leg with its own stamps and odometer', async () => {
    const prev = process.env.CAR_LEG_MODEL;
    process.env.CAR_LEG_MODEL = '1';
    try {
      const calls: any[] = [];
      const legs = [
        { driverId: 'd1', driver: { id: 'd1', name: 'U Aung', department: { name: 'Ops' } }, driverNotedAt: new Date(), driverArrivedAt: null, driverBackAtOfficeAt: null, startOdoKm: 100, startOdoPhoto: 'p.jpg', endOdoKm: null, endOdoPhoto: null },
        { driverId: 'd1', driver: { id: 'd1', name: 'U Aung', department: { name: 'Ops' } }, driverNotedAt: new Date(), driverArrivedAt: new Date(), driverBackAtOfficeAt: new Date(), startOdoKm: 100, startOdoPhoto: 'p.jpg', endOdoKm: 160, endOdoPhoto: 'q.jpg' },
      ];
      const prisma: any = {
        carTripLeg: { findMany: async (args: any) => { calls.push(args); return legs; } },
        carAssignment: {
          findFirst: async () => ({ driverNotedAt: new Date('2026-01-01T00:00:00Z'), driverArrivedAt: null, driverBackAtOfficeAt: null }),
          findMany: async () => { throw new Error('leg mode must not read car_assignments'); },
        },
      };
      const svc: any = new FleetService(prisma, {} as any, {} as any, {} as any, { notify: async () => ({}) } as any, { usersWithPermissions: async () => [] } as any, {} as any);
      const res = await svc.driverMisses('week');
      assert.strictEqual(calls[0]?.where?.odoStatus, 'ACTIVE', 'leg query counts only ACTIVE odometer legs');
      assert.ok(calls[0]?.where?.OR?.some((c: any) => c?.status === 'COMPLETED'), 'leg mode counts completed legs');
      assert.strictEqual(res.totals.trips, 2, 'both legs of the driver count');
      assert.strictEqual(res.totals.missedReady, 1, 'only the open leg missed the Ready stamp');
      assert.strictEqual(res.totals.missedBack, 1);
      assert.strictEqual(res.totals.missedOdoEnd, 1);
      assert.strictEqual(res.drivers[0].missed, 3);
    } finally {
      if (prev === undefined) delete process.env.CAR_LEG_MODEL; else process.env.CAR_LEG_MODEL = prev;
    }
  });

  await test('Phase 7 deriveLegOdoStatus: counts legs that ran, skips released before departure', async () => {
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: 100, departedAt: new Date(), endOdoKm: 160 }, 'COMPLETED'), 'ACTIVE');
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: 100, departedAt: new Date(), endOdoKm: 140 }, 'RELEASED'), 'ACTIVE', 'a leg that departed keeps an ACTIVE odometer when released');
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: 100, departedAt: null, endOdoKm: 140 }, 'CANCELLED'), 'ACTIVE', 'an end reading means the leg ran');
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: 100, departedAt: null, endOdoKm: null }, 'RELEASED'), 'SUPERSEDED', 'old car start reading before departure is superseded');
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: null, departedAt: null, endOdoKm: null }, 'CANCELLED'), 'RELEASED', 'cancelled before any reading is released');
    assert.strictEqual(deriveLegOdoStatus({ startOdoKm: 100, departedAt: null, endOdoKm: null }, 'READY'), 'ACTIVE', 'an active leg keeps an ACTIVE odometer');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
