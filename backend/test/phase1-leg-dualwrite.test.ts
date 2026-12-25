/**
 * Plan §17.6 Phase 1C — compat leg resolver + dual-write sync.
 *
 * Runs against a REAL throwaway Postgres (same pattern as announcement-mine-db):
 * applies every migration with `prisma migrate deploy`, seeds fixtures, then
 * checks the feature flag (system_settings + env), resolver preference/fallback,
 * leg creation/update, status transitions, new-cycle replacement, terminal
 * legs, shared/convoy rows, odometer mirror parity, expense links, change logs,
 * concurrent sync, mid-flow restart and flag-off rollback.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase1-leg-dualwrite.test.ts
 */
const assert = require('assert');
const { execSync } = require('child_process');
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log('  ok ' + name);
    })
    .catch((e: unknown) => {
      failures.push(name + ': ' + (e instanceof Error ? e.message : String(e)));
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.stack ?? e.message : e));
    });
}

// The deploy gate sets MINE_DB_REQUIRED=1 on full runs: a skip is a failure.
const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 20;
function skipOrFail(reason: string): void {
  if (DB_REQUIRED) {
    console.error('  FAIL real database required but unavailable: ' + reason);
    console.log('\n0 passed, 1 failed (required database missing)');
    process.exit(1);
  }
  console.log('  SKIP — ' + reason + '; real-DB suite not run');
  console.log('\n0 passed, 0 failed (skipped)');
}

function pgUrlFromDocker(): string | null {
  try {
    const out = execSync(
      `docker exec ams-test-db-1 psql -U ams -d postgres -tAc "SELECT 'ok'"`,
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!out.includes('ok')) throw new Error('no ok');
    const pw = execSync(
      `docker exec ams-test-db-1 sh -c 'printenv POSTGRES_PASSWORD'`,
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return `postgresql://ams:${pw}@127.0.0.1:8032/ams_test_${process.pid}`;
  } catch { return null; }
}

function withDbName(url: string, name: string): string {
  const q = url.indexOf('?');
  const base = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q);
  return base.slice(0, base.lastIndexOf('/') + 1) + name + query;
}

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const U = id(3001);
const V1 = id(3002);
const V2 = id(3003);
const D1 = id(3004);
const E1 = id(3005);
const E2 = id(3006);
const SG = id(3007);
const A = (n: number) => id(3100 + n);
const R = (n: number) => id(3200 + n);
const CR = (n: number) => id(3300 + n);
const T = (n: number) => id(3500 + n);
const TS = '2026-12-20 01:00:00';

async function main() {
  console.log('\n-- Plan §17.6 Phase 1C compat resolver + dual-write --');
  delete process.env.CAR_LEG_MODEL;

  let dbUrl: string | null = null;
  let ownDb = false;
  if (process.env.TEST_PG_URL) {
    ownDb = true;
    dbUrl = withDbName(process.env.TEST_PG_URL, `phase1_dualwrite_${process.pid}`);
  } else if (process.env.DATABASE_URL) {
    dbUrl = process.env.DATABASE_URL;
  } else {
    const dockerUrl = pgUrlFromDocker();
    if (dockerUrl) {
      ownDb = true;
      dbUrl = withDbName(dockerUrl, `phase1_dualwrite_${process.pid}`);
    }
  }
  if (!dbUrl) {
    skipOrFail('no TEST_PG_URL / DATABASE_URL and no ams-test-db reachable');
    return;
  }

  const dbName = dbUrl.slice(dbUrl.lastIndexOf('/') + 1).split('?')[0];
  let client: any;
  try {
    if (ownDb) {
      const base = dbUrl.slice(0, dbUrl.lastIndexOf('/')) + '/postgres';
      const setup = new PrismaClient({ datasources: { db: { url: base } } });
      await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await setup.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      await setup.$disconnect();
      const cli = [
        process.cwd() + '/node_modules/.bin/prisma',
        'node_modules/.bin/prisma',
        '/app/node_modules/.bin/prisma',
      ].find((f) => fs.existsSync(f));
      if (!cli) throw new Error('prisma CLI not found under node_modules');
      execSync(`DATABASE_URL="${dbUrl}" "${cli}" migrate deploy --schema prisma/schema.prisma`,
        { cwd: process.cwd(), encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    client = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await client.$connect();
  } catch (e: any) {
    skipOrFail('real database not available: ' + (e?.message ?? e));
    return;
  }

  const bf = require('../src/cars/leg-model');
  const { syncTripMirror } = require('../src/cars/trip-mirror');

  const q = (sql: string): Promise<any[]> => client.$queryRawUnsafe(sql);
  const one = async (sql: string): Promise<any> => (await q(sql))[0];
  const countOf = async (sql: string): Promise<number> => Number((await one(sql)).n);

  const lit = (v: any): string => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return String(v);
    if (v instanceof Date) return `'${v.toISOString()}'`;
    return `'${String(v).replace(/'/g, "''")}'`;
  };
  const seed = async (table: string, row: Record<string, any>): Promise<void> => {
    const cols = Object.keys(row).map((k) => `"${k}"`).join(',');
    const vals = Object.values(row).map(lit).join(',');
    await client.$executeRawUnsafe(`INSERT INTO "${table}" (${cols}) VALUES (${vals})`);
  };

  async function addCar(
    n: number,
    opts: { a?: Record<string, any>; trip?: Record<string, any>; cr?: Record<string, any> } = {},
  ): Promise<void> {
    await seed('request_documents', {
      id: R(n), docNumber: `PHASE1C-${n}`, title: 'Phase 1C dual-write', requesterId: U, createdAt: TS, updatedAt: TS,
    });
    await seed('car_requests', {
      id: CR(n), requestId: R(n), destination: 'Test destination', startDate: TS, endDate: TS, updatedAt: TS,
      ...(opts.cr || {}),
    });
    await seed('car_assignments', {
      id: A(n), requestId: R(n), carRequestId: CR(n), vehicleId: V1, assignedById: U,
      ...(opts.a || {}),
    });
    if (opts.trip) {
      await seed('car_trips', {
        id: T(n), assignmentId: A(n), updatedAt: TS, ...opts.trip,
      });
    }
  }

  // ---------------------------------------------------------------- fixtures
  await seed('users', {
    id: U, username: 'phase1_dualwrite_user', passwordHash: 'x', fullName: 'Phase One C',
    createdAt: TS, updatedAt: TS,
  });
  await seed('vehicles', {
    id: V1, vehicleNo: 'PHASE1-CAR-1', brandModel: 'Test Car 1', createdAt: TS, updatedAt: TS,
  });
  await seed('vehicles', {
    id: V2, vehicleNo: 'PHASE1-CAR-2', brandModel: 'Test Car 2', createdAt: TS, updatedAt: TS,
  });
  await seed('drivers', {
    id: D1, name: 'Driver One', createdAt: TS, updatedAt: TS,
  });

  // n=1 legacy row (backed by an existing leg, created by backfill SQL style)
  await addCar(1, {});
  // n=2 fresh row with no leg yet (legacy row created after backfill)
  await addCar(2, {});
  // n=3 reassignment cycle fixture (initially released + leg 1)
  await addCar(3, {});
  // n=4 shared group member 1
  await addCar(4, { cr: { sharedTripId: SG } });
  // n=5 shared group member 2
  await addCar(5, { cr: { sharedTripId: SG } });
  // n=6 expense fixture (trip + linked expense + standalone fuel)
  await addCar(6, { trip: { status: 'STARTED', startMileage: 1000 } });
  await seed('car_expenses', {
    id: E1, tripId: T(6), vehicleId: V1, type: 'FUEL', amount: 10, createdById: U, createdAt: TS,
  });
  await seed('car_expenses', {
    id: E2, tripId: null, vehicleId: V1, type: 'FUEL', amount: 20, createdById: U, createdAt: TS,
  });

  // n=1: legacy backfill-style leg 1 linked to the assignment
  await seed('car_trip_legs', {
    id: '00000000-0000-4000-8000-000000003801', requestId: R(1), assignmentId: A(1),
    seq: 1, status: 'ASSIGNED', vehicleId: V1, assignedById: U,
  });
  await client.$executeRawUnsafe(
    `UPDATE "car_assignments" SET "activeLegId" = '00000000-0000-4000-8000-000000003801' WHERE id = '${A(1)}'`);

  // ---------------------------------------------------------------- tests
  await test('flag off (default): sync is a no-op and resolver falls back to assignment', async () => {
    const res = await bf.syncLegForAssignment(client, A(2), { changeType: 'ASSIGN' });
    assert.strictEqual(res.skipped, true);
    assert.strictEqual(res.reason, 'flag_off');
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`), 1);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "trip_change_logs"`), 0);
    const view = await bf.resolveActiveLeg(client, { requestId: R(1) });
    assert.strictEqual(view.source, 'assignment');
    assert.strictEqual(view.legId, null);
    assert.strictEqual(view.status, 'ASSIGNED');
    assert.strictEqual(await bf.resolveLegId(client, { requestId: R(1) }), null);
  });

  await test('flag via system_settings car.leg_model=1 enables sync (new Prisma client reads it)', async () => {
    await client.systemSetting.upsert({
      where: { key: bf.LEG_FLAG_KEY },
      create: { key: bf.LEG_FLAG_KEY, value: '1' },
      update: { value: '1' },
    });
    const fresh = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      assert.strictEqual(await bf.legModelEnabled(fresh), true);
    } finally {
      await fresh.$disconnect();
    }
  });

  await test('sync creates Leg 1 for a legacy assignment without a leg', async () => {
    const res = await bf.syncLegForAssignment(client, A(2), {
      actorId: U, actorName: 'admin1', reason: 'first leg', changeType: 'ASSIGN',
    });
    assert.strictEqual(res.skipped, false);
    assert.strictEqual(res.action, 'created');
    assert.strictEqual(res.seq, 1);
    assert.strictEqual(res.status, 'ASSIGNED');
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(2)}'`);
    assert.strictEqual(a.activeLegId, res.legId);
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${res.legId}'`);
    assert.strictEqual(leg.requestId, R(2));
    assert.strictEqual(leg.assignmentId, A(2));
    assert.strictEqual(leg.vehicleId, V1);
    assert.strictEqual(leg.seq, 1);
    const log = await one(`SELECT * FROM "trip_change_logs" WHERE "legId" = '${res.legId}' AND "changeType"='LEG_CREATED'`);
    assert.ok(log, 'LEG_CREATED log expected');
    assert.strictEqual(log.actorName, 'admin1');
    assert.strictEqual(log.reason, 'first leg');
    assert.strictEqual(log.newLegId, res.legId);
  });

  await test('resolver prefers linked leg when flag is on; env CAR_LEG_MODEL overrides DB', async () => {
    const view = await bf.resolveActiveLeg(client, { requestId: R(2) });
    assert.strictEqual(view.source, 'leg');
    assert.strictEqual(view.legId, view.leg.id);
    assert.strictEqual(view.status, 'ASSIGNED');
    process.env.CAR_LEG_MODEL = '0';
    try {
      assert.strictEqual(await bf.legModelEnabled(client), false);
      const offView = await bf.resolveActiveLeg(client, { requestId: R(2) });
      assert.strictEqual(offView.source, 'assignment');
      assert.strictEqual(offView.legId, null);
    } finally {
      delete process.env.CAR_LEG_MODEL;
    }
  });

  await test('status transitions update the same leg: NOTED -> READY -> DEPARTED -> BACK_AT_OFFICE', async () => {
    const legId = (await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(2)}'`)).activeLegId;
    const steps: Array<[Record<string, any>, string]> = [
      [{ driverNotedAt: new Date('2026-12-20 02:00:00') }, 'NOTED'],
      [{ driverArrivedAt: new Date('2026-12-20 03:00:00') }, 'READY'],
      [{ startOdoKm: 4000, startOdoAt: new Date('2026-12-20 03:30:00') }, 'READY'],
      [{ departedAt: new Date('2026-12-20 03:35:00') }, 'DEPARTED'],
      [{ driverBackAtOfficeAt: new Date('2026-12-20 05:00:00'), endOdoKm: 4050, endOdoAt: new Date('2026-12-20 04:50:00') }, 'BACK_AT_OFFICE'],
    ];
    for (const [data, expected] of steps) {
      await client.carAssignment.update({ where: { id: A(2) }, data });
      const res = await bf.syncLegForAssignment(client, A(2), { changeType: 'TEST_STAGE' });
      assert.strictEqual(res.action, 'updated');
      assert.strictEqual(res.legId, legId, 'must keep the same leg id');
      assert.strictEqual(res.status, expected);
    }
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId" = '${A(2)}'`), 1);
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${legId}'`);
    assert.strictEqual(leg.status, 'BACK_AT_OFFICE');
    assert.strictEqual(leg.startOdoKm, 4000);
    assert.strictEqual(leg.endOdoKm, 4050);
    const logs = await q(
      `SELECT "changeType" FROM "trip_change_logs" WHERE "assignmentId" = '${A(2)}' ORDER BY "createdAt"`);
    assert.strictEqual(logs.length, 5, 'creation + 4 status change logs only (start reading alone stays READY)');
    assert.ok(logs.some((l: any) => l.changeType === 'LEG_CREATED'));
    assert.strictEqual(logs.filter((l: any) => l.changeType === 'TEST_STAGE').length, 3);
    // field-only update with no status change adds leg field but no log
    await client.carAssignment.update({ where: { id: A(2) }, data: { tripInstruction: 'edited only' } });
    const resField = await bf.syncLegForAssignment(client, A(2), { changeType: 'INSTRUCTION_EDIT' });
    assert.strictEqual(resField.action, 'updated');
    assert.strictEqual(resField.logId, null, 'field-only sync must not log');
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(2)}'`), 5);
  });

  await test('syncTripMirror + sync keeps leg and trip odometer parity (READY)', async () => {
    await addCar(7, {});
    await client.carAssignment.update({
      where: { id: A(7) },
      data: { driverNotedAt: new Date(), driverArrivedAt: new Date(), startOdoKm: 5000, startOdoAt: new Date(), departedAt: new Date() },
    });
    await bf.syncLegForAssignment(client, A(7), { changeType: 'ASSIGN' });
    await client.$transaction(async (tx: any) => {
      await syncTripMirror(tx, A(7), 'READY');
    });
    await bf.syncLegForAssignment(client, A(7), { changeType: 'ODO_READY' });
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE "assignmentId" = '${A(7)}'`);
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(7)}'`);
    assert.strictEqual(leg.startOdoKm, 5000);
    assert.strictEqual(leg.status, 'DEPARTED');
    assert.strictEqual(trip.status, 'STARTED');
    assert.strictEqual(trip.startMileage, 5000);
    assert.strictEqual(trip.legId, leg.id);
  });

  await test('syncTripMirror BACK closes the leg COMPLETED and keeps end mileage parity', async () => {
    await client.carAssignment.update({
      where: { id: A(7) },
      data: { driverBackAtOfficeAt: new Date(), endOdoKm: 5050, endOdoAt: new Date() },
    });
    await client.$transaction(async (tx: any) => {
      await syncTripMirror(tx, A(7), 'BACK');
    });
    await bf.syncLegForAssignment(client, A(7), { changeType: 'ODO_BACK' });
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE "assignmentId" = '${A(7)}'`);
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(7)}'`);
    assert.strictEqual(leg.status, 'COMPLETED');
    assert.strictEqual(leg.endOdoKm, 5050);
    assert.strictEqual(trip.status, 'COMPLETED');
    assert.strictEqual(trip.endMileage, 5050);
    assert.strictEqual(trip.legId, leg.id);
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(7)}'`);
    assert.strictEqual(a.activeLegId, leg.id, 'pointer stays on the terminal leg');
  });

  await test('leg odometer wins over a drifted trip mirror on resync', async () => {
    await client.carTrip.update({ where: { assignmentId: A(7) }, data: { startMileage: 4900, endMileage: 5099 } });
    await bf.syncLegForAssignment(client, A(7), { changeType: 'ODO_RESYNC' });
    const trip = await one(`SELECT "startMileage", "endMileage" FROM "car_trips" WHERE "assignmentId" = '${A(7)}'`);
    assert.strictEqual(trip.startMileage, 5000);
    assert.strictEqual(trip.endMileage, 5050);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(7)}' AND "changeType" = 'ODO_RESYNC'`), 0, 'odometer-only resync must not log');
  });

  await test('released assignment keeps same terminal leg; reassign cycle creates Leg 2', async () => {
    await client.carAssignment.update({ where: { id: A(3) }, data: { releasedAt: new Date('2026-12-20 06:00:00') } });
    const r1 = await bf.syncLegForAssignment(client, A(3), { changeType: 'RELEASE' });
    assert.strictEqual(r1.action, 'created');
    assert.strictEqual(r1.status, 'RELEASED');
    const leg1 = r1.legId;

    // fresh assignment cycle reusing the same assignment row (assign/reassign)
    await client.carAssignment.update({
      where: { id: A(3) },
      data: {
        releasedAt: null, driverNotedAt: null, driverArrivedAt: null,
        driverBackAtOfficeAt: null, startOdoKm: null, startOdoAt: null,
        endOdoKm: null, endOdoAt: null, assignedAt: new Date('2026-12-21 01:00:00'),
        vehicleId: V2, driverId: D1,
      },
    });
    const r2 = await bf.syncLegForAssignment(client, A(3), { changeType: 'REASSIGN', newCycle: true });
    assert.strictEqual(r2.action, 'replaced');
    assert.strictEqual(r2.seq, 2);
    assert.strictEqual(r2.status, 'ASSIGNED');
    assert.strictEqual(r2.oldLegId, leg1);
    assert.notStrictEqual(r2.legId, leg1);
    const oldLeg = await one(`SELECT status FROM "car_trip_legs" WHERE id = '${leg1}'`);
    assert.strictEqual(oldLeg.status, 'RELEASED');
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(3)}'`);
    assert.strictEqual(a.activeLegId, r2.legId);
    const newLeg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${r2.legId}'`);
    assert.strictEqual(newLeg.vehicleId, V2);
    assert.strictEqual(newLeg.driverId, D1);
    const log = await one(
      `SELECT * FROM "trip_change_logs" WHERE "changeType" = 'LEG_REPLACED' AND "legId" = '${r2.legId}'`);
    assert.ok(log, 'LEG_REPLACED log expected');
    assert.strictEqual(log.oldLegId, leg1);
    assert.strictEqual(log.newLegId, r2.legId);
    assert.strictEqual(log.before.vehicleId, V1);
    assert.strictEqual(log.after.vehicleId, V2);
  });

  await test('shared-trip group: each request gets its own active leg, sharedTripId untouched', async () => {
    const r4 = await bf.syncLegForAssignment(client, A(4), { changeType: 'ASSIGN' });
    const r5 = await bf.syncLegForAssignment(client, A(5), { changeType: 'ASSIGN' });
    assert.strictEqual(r4.skipped, false);
    assert.strictEqual(r5.skipped, false);
    assert.notStrictEqual(r4.legId, r5.legId);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId" IN ('${A(4)}','${A(5)}')`), 2);
    const crs = await q(`SELECT "sharedTripId" FROM "car_requests" WHERE id IN ('${CR(4)}','${CR(5)}')`);
    assert.ok(crs.every((r: any) => r.sharedTripId === SG));
    const view = await bf.resolveActiveLeg(client, { requestId: R(5) });
    assert.strictEqual(view.source, 'leg');
    assert.strictEqual(view.assignmentId, A(5));
  });

  await test('linked trip expense gets legId; standalone fuel stays NULL', async () => {
    await bf.syncLegForAssignment(client, A(6), { changeType: 'SYNC' });
    const trip = await one(`SELECT "legId" FROM "car_trips" WHERE id = '${T(6)}'`);
    const linked = await one(`SELECT "legId" FROM "car_expenses" WHERE id = '${E1}'`);
    const standalone = await one(`SELECT "legId" FROM "car_expenses" WHERE id = '${E2}'`);
    assert.ok(trip.legId);
    assert.strictEqual(linked.legId, trip.legId);
    assert.strictEqual(standalone.legId, null);
  });

  await test('restart mid-flow: new Prisma client resumes the same leg without duplicating', async () => {
    const fresh = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      await fresh.carAssignment.update({ where: { id: A(4) }, data: { driverNotedAt: new Date() } });
      const legBefore = await fresh.$queryRawUnsafe(
        `SELECT "activeLegId" FROM "car_assignments" WHERE id = $1::uuid`, A(4));
      const res = await bf.syncLegForAssignment(fresh, A(4), { changeType: 'RESTART_RESUME' });
      assert.strictEqual(res.action, 'updated');
      assert.strictEqual(res.status, 'NOTED');
      assert.strictEqual(res.legId, legBefore[0].activeLegId);
      const view = await bf.resolveActiveLeg(fresh, { assignmentId: A(4) });
      assert.strictEqual(view.source, 'leg');
      assert.strictEqual(view.status, 'NOTED');
    } finally {
      await fresh.$disconnect();
    }
  });

  await test('concurrent sync calls serialize on the assignment and keep one leg', async () => {
    await client.carAssignment.update({
      where: { id: A(5) },
      data: { driverNotedAt: new Date(), pendingOdoStage: 'READY' },
    });
    const c1 = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    const c2 = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      const [r1, r2] = await Promise.all([
        bf.syncLegForAssignment(c1, A(5), { changeType: 'CONCURRENT_A' }),
        bf.syncLegForAssignment(c2, A(5), { changeType: 'CONCURRENT_B' }),
      ]);
      assert.ok(!r1.skipped && !r2.skipped);
      assert.strictEqual(r1.legId, r2.legId);
      assert.strictEqual(r1.status, 'READY');
      assert.strictEqual(await countOf(
        `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId" = '${A(5)}'`), 1);
    } finally {
      await c1.$disconnect();
      await c2.$disconnect();
    }
  });

  await test('resolver falls back to assignment when flag is on but activeLegId is null', async () => {
    await addCar(8, { a: { driverNotedAt: new Date() } });
    const view = await bf.resolveActiveLeg(client, { requestId: R(8) });
    assert.strictEqual(view.source, 'assignment');
    assert.strictEqual(view.legId, null);
    assert.strictEqual(view.status, 'NOTED');
  });

  await test('flag off after being on stops new writes and reads use the projection', async () => {
    await client.systemSetting.update({ where: { key: bf.LEG_FLAG_KEY }, data: { value: '0' } });
    const beforeLegs = await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`);
    await client.carAssignment.update({ where: { id: A(8) }, data: { driverArrivedAt: new Date() } });
    const res = await bf.syncLegForAssignment(client, A(8), { changeType: 'OFF' });
    assert.strictEqual(res.skipped, true);
    assert.strictEqual(res.reason, 'flag_off');
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`), beforeLegs);
    const view = await bf.resolveActiveLeg(client, { requestId: R(2) });
    assert.strictEqual(view.source, 'assignment');
    assert.strictEqual(view.legId, null);
    await client.systemSetting.update({ where: { key: bf.LEG_FLAG_KEY }, data: { value: '1' } });
  });

  await test('verification: all assignments have one active leg and no mirror pointer drift', async () => {
    const rows = await q(
      `SELECT a.id, a."activeLegId" IS NOT NULL AS linked FROM "car_assignments" a
        WHERE a.id IN ('${A(2)}','${A(3)}','${A(4)}','${A(5)}','${A(6)}','${A(7)}')`);
    assert.ok(rows.every((r: any) => r.linked), 'every synced assignment has a pointer');
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trips" t JOIN "car_assignments" a ON a.id = t."assignmentId"
       WHERE t."legId" IS DISTINCT FROM a."activeLegId"`), 0);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trip_legs" l JOIN "car_assignments" a ON a."activeLegId" = l.id
       WHERE l."assignmentId" <> a.id OR l."requestId" <> a."requestId"`), 0);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM (
         SELECT "requestId" FROM "car_trip_legs"
         WHERE status IN ('ASSIGNED','NOTED','READY','DEPARTED','BACK_AT_OFFICE')
         GROUP BY "requestId" HAVING count(*) > 1
       ) x`), 0);
  });

  await test('field-only pending/requester/OCR sync copies fields without logs', async () => {
    await addCar(9, {});
    const r0 = await bf.syncLegForAssignment(client, A(9), { changeType: 'ASSIGN' });
    assert.strictEqual(r0.action, 'created');
    const log0 = await countOf(`SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(9)}'`);
    const ts = new Date('2026-12-20 07:15:00');
    // requester stamps + OCR fields do not change status: sync copies them silently
    await client.carAssignment.update({
      where: { id: A(9) },
      data: {
        pendingOdoKm: 4321,
        requesterReadyAt: ts, requesterEtaCardSentAt: ts, requesterArrivedAt: ts,
        odoReadKm: 4300, odoReadAt: ts, odoReadSource: 'ocr', odoReadConfidence: 'high',
      },
    });
    const r1 = await bf.syncLegForAssignment(client, A(9), {});
    assert.strictEqual(r1.action, 'updated');
    assert.strictEqual(r1.logId, null);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(9)}'`), log0, 'field-only sync must not log');
    // arming a pending capture changes the derived status: fields copy + lifecycle log
    await client.carAssignment.update({
      where: { id: A(9) },
      data: {
        pendingOdoStage: 'READY', pendingOdoPhoto: 'phase1c-pending.jpg', pendingOdoFileId: 'file-9',
        pendingOdoKm: 4321, pendingOdoAt: ts,
      },
    });
    const r2 = await bf.syncLegForAssignment(client, A(9), { changeType: 'PENDING_ODO' });
    assert.strictEqual(r2.status, 'READY');
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${r2.legId}'`);
    assert.strictEqual(leg.pendingOdoStage, 'READY');
    assert.strictEqual(leg.pendingOdoPhoto, 'phase1c-pending.jpg');
    assert.strictEqual(leg.pendingOdoFileId, 'file-9');
    assert.strictEqual(leg.pendingOdoKm, 4321);
    assert.strictEqual(new Date(leg.pendingOdoAt).toISOString(), ts.toISOString());
    assert.strictEqual(new Date(leg.requesterReadyAt).toISOString(), ts.toISOString());
    assert.strictEqual(new Date(leg.requesterEtaCardSentAt).toISOString(), ts.toISOString());
    assert.strictEqual(new Date(leg.requesterArrivedAt).toISOString(), ts.toISOString());
    assert.strictEqual(leg.odoReadKm, 4300);
    assert.strictEqual(leg.odoReadSource, 'ocr');
    assert.strictEqual(leg.odoReadConfidence, 'high');
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(9)}'`), log0 + 1, 'status change logs once');
  });

  await test('janitor release fields sync status RELEASED and log once', async () => {
    const ts = new Date('2026-12-20 08:00:00');
    await client.carAssignment.update({
      where: { id: A(9) },
      data: { releasedAt: ts, estimatedReturnAt: null },
    });
    const res = await bf.syncLegForAssignment(client, A(9), { changeType: 'AUTO_RELEASE' });
    assert.strictEqual(res.action, 'updated');
    assert.strictEqual(res.status, 'RELEASED');
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${res.legId}'`);
    assert.strictEqual(leg.status, 'RELEASED');
    assert.strictEqual(leg.estimatedReturnAt, null);
    assert.strictEqual(new Date(leg.releasedAt).toISOString(), ts.toISOString());
    const rows = await q(`SELECT "changeType" FROM "trip_change_logs" WHERE "assignmentId" = '${A(9)}' ORDER BY "createdAt"`);
    assert.deepStrictEqual(rows.map((r: any) => r.changeType), ['LEG_CREATED', 'PENDING_ODO', 'AUTO_RELEASE']);
  });

  await test('read middleware overlays linked leg fields (incl. nested include) and falls back when flag off', async () => {
    const c = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      bf.installLegReadMiddleware(c);
      // sync must read the assignment projection itself, not the overlay
      await client.carAssignment.update({ where: { id: A(9) }, data: { tripInstruction: 'sync-through-middleware' } });
      const sr = await bf.syncLegForAssignment(c, A(9), {});
      assert.strictEqual(sr.action, 'updated');
      const syncedLeg = await one(`SELECT "tripInstruction" FROM "car_trip_legs" WHERE id = '${sr.legId}'`);
      assert.strictEqual(syncedLeg.tripInstruction, 'sync-through-middleware', 'sync bypasses read overlay');
      // drift only the projection: the leg stays authoritative while flag is on
      await client.$executeRawUnsafe(
        `UPDATE "car_assignments" SET "odoReadKm" = 999, "tripInstruction" = 'stale-assignment', "pendingOdoStage" = 'BACK' WHERE id = '${A(9)}'`);
      const row = await c.carAssignment.findUnique({ where: { id: A(9) } });
      assert.strictEqual(row.odoReadKm, 4300, 'top-level read prefers leg');
      assert.strictEqual(row.tripInstruction, 'sync-through-middleware', 'top-level read prefers leg');
      assert.strictEqual(row.pendingOdoStage, 'READY', 'top-level read prefers leg');
      const nested = await c.requestDocument.findUnique({
        where: { id: R(9) },
        include: { carRequest: { include: { assignment: true } } },
      });
      assert.strictEqual(nested.carRequest.assignment.odoReadKm, 4300, 'nested include prefers leg');
      assert.strictEqual(nested.carRequest.assignment.pendingOdoStage, 'READY', 'nested include prefers leg');
      // flag off: old projection row is returned unchanged (rollback path)
      await client.systemSetting.update({ where: { key: bf.LEG_FLAG_KEY }, data: { value: '0' } });
      const off = await c.carAssignment.findUnique({ where: { id: A(9) } });
      assert.strictEqual(off.odoReadKm, 999, 'flag off falls back to assignment projection');
      assert.strictEqual(off.pendingOdoStage, 'BACK', 'flag off falls back to assignment projection');
      await client.systemSetting.update({ where: { key: bf.LEG_FLAG_KEY }, data: { value: '1' } });
    } finally {
      await c.$disconnect();
    }
  });

  await test('raw SQL leg joins fall back to projection when flag is on but activeLegId is null', async () => {
    await client.$executeRawUnsafe(`DELETE FROM "car_trip_legs" WHERE "assignmentId" = '${A(2)}'`);
    await client.$executeRawUnsafe(
      `UPDATE "car_assignments" SET "activeLegId" = NULL, "vehicleId" = '${V2}', "startOdoKm" = 500, "startOdoAt" = '2026-12-20 02:00:00', "endOdoKm" = 600, "endOdoAt" = '2026-12-20 03:00:00', "pendingOdoStage" = NULL, "pendingOdoAt" = NULL WHERE id = '${A(2)}'`);
    await client.$executeRawUnsafe(
      `UPDATE "request_documents" SET "docType" = 'CAR_REQUEST', status = 'COMPLETED' WHERE id = '${R(2)}'`);
    const issueSql = require('../src/cars/odometer-issues.sql');
    const rows = await client.$queryRaw`
      SELECT a.id FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
      LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
      WHERE a.id = ${A(2)}::uuid AND ${issueSql.carIssueBaseSql(true)}`;
    assert.strictEqual(rows.length, 0, 'flag on + activeLegId null must use the assignment projection');
    const { OdometerGapsService } = require('../src/cars/odometer-gaps.service');
    const gaps = new OdometerGapsService(client as any, null as any, null as any);
    const readings = await (gaps as any).boundaryReadings([V2], new Date('2026-12-25T00:00:00Z'));
    const r2 = readings.find((x: any) => x.vehicleId === V2);
    assert.ok(r2 && r2.km === 600, 'gap boundary must use projection when activeLegId is null');
    // A manual trip mileage still counts even when a linked leg has no odometer value.
    await client.$executeRawUnsafe(
      `UPDATE "car_assignments" SET "startOdoKm" = NULL, "startOdoAt" = NULL, "endOdoKm" = NULL, "endOdoAt" = NULL WHERE id = '${A(2)}'`);
    await client.$executeRawUnsafe(
      `INSERT INTO "car_trip_legs" (id, "requestId", "assignmentId", seq, status, "vehicleId", "assignedById", "startOdoKm", "endOdoKm") VALUES ('00000000-0000-4000-8000-000000003902', '${R(2)}', '${A(2)}', 1, 'COMPLETED', '${V2}', '${U}', NULL, NULL)`);
    await client.$executeRawUnsafe(
      `UPDATE "car_assignments" SET "activeLegId" = '00000000-0000-4000-8000-000000003902' WHERE id = '${A(2)}'`);
    await client.$executeRawUnsafe(
      `INSERT INTO "car_trips" (id, "assignmentId", status, "startMileage", "endMileage", "updatedAt") VALUES ('${T(2)}', '${A(2)}', 'COMPLETED', 500, 600, '${TS}')`);
    const stillNoIssue = await client.$queryRaw`
      SELECT a.id FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
      LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
      WHERE a.id = ${A(2)}::uuid AND ${issueSql.carIssueBaseSql(true)}`;
    assert.strictEqual(stillNoIssue.length, 0, 'manual trip mileage must still clear a missing-reading issue');
  });

  // cleanup
  try {
    await client.$disconnect();
    if (ownDb) {
      const setup = new PrismaClient({ datasources: { db: { url: dbUrl.slice(0, dbUrl.lastIndexOf('/')) + '/postgres' } } });
      await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await setup.$disconnect();
    } else {
      const c2 = new PrismaClient({ datasources: { db: { url: dbUrl } } });
      await c2.$executeRawUnsafe(`DELETE FROM "request_documents" WHERE "docNumber" LIKE 'PHASE1C-%'`);
      await c2.$executeRawUnsafe(`DELETE FROM "drivers" WHERE id = '${D1}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "vehicles" WHERE id IN ('${V1}','${V2}')`);
      await c2.$executeRawUnsafe(`DELETE FROM "users" WHERE id = '${U}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "system_settings" WHERE key = '${bf.LEG_FLAG_KEY}'`);
      await c2.$disconnect();
    }
  } catch { /* best-effort cleanup */ }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
  if (DB_REQUIRED && passed !== EXPECTED_TESTS) {
    console.error(`FAIL: expected ${EXPECTED_TESTS} tests, ran ${passed}`);
    process.exit(1);
  }
  process.exit(0);
}

main();
