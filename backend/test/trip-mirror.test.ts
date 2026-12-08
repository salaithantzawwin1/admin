/**
 * Option (b) — the car_trips mirror written by the Ready/Back odometer gate.
 * Pure unit test of syncTripMirror with an in-memory fake db.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/trip-mirror.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { syncTripMirror } = require('../src/cars/trip-mirror');

function makeDb(row: Record<string, any>, trips: Record<string, any> = {}) {
  const db: any = {
    carAssignment: { findUnique: async () => row },
    carTrip: {
      findUnique: async (args: any) => trips[args.where.assignmentId] ?? null,
      upsert: async (args: any) => {
        const key = args.where.assignmentId;
        if (trips[key]) { trips[key] = { ...trips[key], ...args.update }; return trips[key]; }
        trips[key] = { assignmentId: key, ...args.create };
        return trips[key];
      },
    },
  };
  return { db, trips };
}

async function main() {
  console.log('trip mirror (option b)');

  await test('READY creates a STARTED trip carrying the departure reading', async () => {
    const { db, trips } = makeDb({ startOdoKm: 45210, endOdoKm: null, startOdoAt: new Date('2026-12-08T05:00:00Z') });
    await syncTripMirror(db, 'a-1', 'READY');
    assert.strictEqual(trips['a-1'].status, 'STARTED');
    assert.strictEqual(trips['a-1'].startMileage, 45210);
    assert.ok(trips['a-1'].startedAt instanceof Date);
    assert.strictEqual(trips['a-1'].endMileage, undefined);
  });

  await test('BACK closes it COMPLETED with the return reading', async () => {
    const { db, trips } = makeDb({ startOdoKm: 45210, endOdoKm: 45320 });
    await syncTripMirror(db, 'a-1', 'BACK');
    assert.strictEqual(trips['a-1'].status, 'COMPLETED');
    assert.strictEqual(trips['a-1'].startMileage, 45210);
    assert.strictEqual(trips['a-1'].endMileage, 45320);
    assert.ok(trips['a-1'].completedAt instanceof Date);
  });

  await test('a corrected return updates endMileage and stays COMPLETED', async () => {
    const row: any = { startOdoKm: 45210, endOdoKm: 45320 };
    const { db, trips } = makeDb(row);
    await syncTripMirror(db, 'a-1', 'BACK');
    row.endOdoKm = 45321;
    await syncTripMirror(db, 'a-1', 'BACK');
    assert.strictEqual(trips['a-1'].status, 'COMPLETED');
    assert.strictEqual(trips['a-1'].endMileage, 45321);
  });

  await test('a corrected departure after completion does not re-open the trip', async () => {
    const row: any = { startOdoKm: 45210, endOdoKm: 45320 };
    const { db, trips } = makeDb(row);
    await syncTripMirror(db, 'a-1', 'BACK');
    row.startOdoKm = 45211;
    await syncTripMirror(db, 'a-1', 'READY');
    assert.strictEqual(trips['a-1'].status, 'COMPLETED', 'status must stay COMPLETED');
    assert.strictEqual(trips['a-1'].startMileage, 45211, 'the correction lands');
    assert.strictEqual(trips['a-1'].endMileage, 45320);
  });

  await test('a leg with no reading invents nothing', async () => {
    const ready = makeDb({ startOdoKm: null, endOdoKm: null });
    await syncTripMirror(ready.db, 'a-1', 'READY');
    assert.strictEqual(ready.trips['a-1'], undefined);
    const back = makeDb({ startOdoKm: 45210, endOdoKm: null });
    await syncTripMirror(back.db, 'a-1', 'BACK');
    assert.strictEqual(back.trips['a-1'], undefined);
  });

  await test('BACK with no departure reading anywhere creates no trip', async () => {
    const { db, trips } = makeDb({ startOdoKm: null, endOdoKm: 45320 });
    await syncTripMirror(db, 'a-1', 'BACK');
    assert.strictEqual(trips['a-1'], undefined, 'no COMPLETED row with a null start');
  });

  await test('BACK closes a panel-started trip that carries its own startMileage', async () => {
    const { db, trips } = makeDb({ startOdoKm: null, endOdoKm: 45320 }, {
      'a-1': { assignmentId: 'a-1', status: 'STARTED', startMileage: 45200 },
    });
    await syncTripMirror(db, 'a-1', 'BACK');
    assert.strictEqual(trips['a-1'].status, 'COMPLETED');
    assert.strictEqual(trips['a-1'].startMileage, 45200);
    assert.strictEqual(trips['a-1'].endMileage, 45320);
  });

  await test('a convoy writes one mirror row per assignment, never sharing one', async () => {
    const trips: Record<string, any> = {};
    const one = makeDb({ startOdoKm: 1000, endOdoKm: null }, trips);
    const two = makeDb({ startOdoKm: 1000, endOdoKm: null }, trips);
    await syncTripMirror(one.db, 'a-1', 'READY');
    await syncTripMirror(two.db, 'a-2', 'READY');
    assert.strictEqual(Object.keys(trips).length, 2);
    assert.strictEqual(trips['a-1'].startMileage, 1000);
    assert.strictEqual(trips['a-2'].startMileage, 1000);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { for (const f of failures) console.error('  ✗ ' + f); process.exit(1); }
}

main();
