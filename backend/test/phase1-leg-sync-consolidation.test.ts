/**
 * Plan §17.6.4 A11 — consolidated trip-mirror + leg sync helper and
 * clearPendingOdometer Prisma transaction path.
 *
 * Runs against a REAL throwaway Postgres (same pattern as phase1-leg-dualwrite):
 * checks that one `syncTripMirror` call updates the `car_trips` mirror AND the
 * canonical `car_trip_legs` row/pointer/log (including stale-overlay and
 * mirror-skip cases), and that `clearPendingOdometer` uses Prisma `updateMany`
 * inside the transaction and syncs the active leg.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase1-leg-sync-consolidation.test.ts
 */
require('reflect-metadata');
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

const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 8;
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
const U = id(4001);
const V1 = id(4002);
const D1 = id(4003);
const A = (n: number) => id(4100 + n);
const R = (n: number) => id(4200 + n);
const CR = (n: number) => id(4300 + n);
const TS = '2026-12-20 01:00:00';

async function main() {
  console.log('\n-- Plan §17.6.4 A11 trip-mirror + leg sync helper / clearPending Prisma tx --');
  delete process.env.CAR_LEG_MODEL;

  let dbUrl: string | null = null;
  let ownDb = false;
  if (process.env.TEST_PG_URL) {
    ownDb = true;
    dbUrl = withDbName(process.env.TEST_PG_URL, `phase1_sync_${process.pid}`);
  } else if (process.env.DATABASE_URL) {
    dbUrl = process.env.DATABASE_URL;
  } else {
    const dockerUrl = pgUrlFromDocker();
    if (dockerUrl) {
      ownDb = true;
      dbUrl = withDbName(dockerUrl, `phase1_sync_${process.pid}`);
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
  const { CarsService } = require('../src/cars/cars.service');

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
    opts: { a?: Record<string, any>; cr?: Record<string, any>; doc?: Record<string, any> } = {},
  ): Promise<void> {
    await seed('request_documents', {
      id: R(n), docNumber: `PHASE1SYNC-${n}`, docType: 'CAR_REQUEST', status: 'IN_PROGRESS',
      title: 'Phase 1C sync helper', requesterId: U, createdAt: TS, updatedAt: TS,
      ...(opts.doc || {}),
    });
    await seed('car_requests', {
      id: CR(n), requestId: R(n), destination: 'Test destination', startDate: TS, endDate: TS, updatedAt: TS,
      ...(opts.cr || {}),
    });
    await seed('car_assignments', {
      id: A(n), requestId: R(n), carRequestId: CR(n), vehicleId: V1, assignedById: U,
      ...(opts.a || {}),
    });
  }

  // ---------------------------------------------------------------- fixtures
  await seed('users', {
    id: U, username: 'phase1_sync_user', passwordHash: 'x', fullName: 'Phase Sync',
    createdAt: TS, updatedAt: TS,
  });
  await seed('vehicles', {
    id: V1, vehicleNo: 'PHASE1SYNC-CAR-1', brandModel: 'Test Car', createdAt: TS, updatedAt: TS,
  });
  await seed('drivers', {
    id: D1, name: 'Driver Sync', createdAt: TS, updatedAt: TS,
  });

  await addCar(1, {
    a: { startOdoKm: 45000, startOdoAt: new Date('2026-12-20T02:00:00Z'), departedAt: new Date('2026-12-20T02:05:00Z'), driverNotedAt: new Date('2026-12-20T01:30:00Z') },
  });
  await addCar(2, {
    a: { startOdoKm: 45210, startOdoAt: new Date('2026-12-20T02:10:00Z') },
  });
  await addCar(3, {
    a: { endOdoKm: 46000, endOdoAt: new Date('2026-12-20T05:00:00Z'), driverBackAtOfficeAt: new Date('2026-12-20T05:05:00Z') },
  });
  await addCar(4, {
    a: {
      pendingOdoStage: 'READY', pendingOdoPhoto: 'phase1-sync.jpg', pendingOdoFileId: 'phase1-sync-file',
      pendingOdoKm: 341250, pendingOdoAt: new Date('2026-12-20T02:20:00Z'),
    },
  });

  // ---------------------------------------------------------------- tests
  await test('flag off: syncTripMirror keeps the trip mirror and creates no leg', async () => {
    await syncTripMirror(client, A(2), 'READY');
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(2)}'`);
    assert.ok(trip, 'trip mirror created');
    assert.strictEqual(trip.status, 'STARTED');
    assert.strictEqual(trip.startMileage, 45210);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId" = '${A(2)}'`), 0);
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(2)}'`);
    assert.strictEqual(a.activeLegId, null);
  });

  await test('flag on: one syncTripMirror call creates trip + leg + pointer + log', async () => {
    await client.systemSetting.upsert({
      where: { key: bf.LEG_FLAG_KEY },
      create: { key: bf.LEG_FLAG_KEY, value: '1' },
      update: { value: '1' },
    });
    await syncTripMirror(client, A(1), 'READY', {
      actorId: U, actorName: 'admin1', changeType: 'ODO_READY',
    });
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(1)}'`);
    assert.ok(trip, 'trip mirror created');
    assert.strictEqual(trip.status, 'STARTED');
    assert.strictEqual(trip.startMileage, 45000);
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(1)}'`);
    assert.ok(a.activeLegId, 'activeLegId pointer set');
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${a.activeLegId}'`);
    assert.strictEqual(leg.assignmentId, A(1));
    assert.strictEqual(leg.requestId, R(1));
    assert.strictEqual(leg.seq, 1);
    assert.strictEqual(leg.status, 'DEPARTED');
    assert.strictEqual(leg.startOdoKm, 45000);
    assert.strictEqual(trip.legId, leg.id, 'trip.legId points at the leg');
    const logs = await q(`SELECT "changeType" FROM "trip_change_logs" WHERE "requestId" = '${R(1)}'`);
    assert.deepStrictEqual(logs.map((l: any) => l.changeType), ['LEG_CREATED']);
  });

  await test('BACK via syncTripMirror updates both trip and the same leg without duplicate caller sync', async () => {
    await client.carAssignment.update({
      where: { id: A(1) },
      data: {
        endOdoKm: 45080, endOdoAt: new Date('2026-12-20T04:00:00Z'),
        driverBackAtOfficeAt: new Date('2026-12-20T04:05:00Z'),
      },
    });
    const before = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(1)}'`);
    await syncTripMirror(client, A(1), 'BACK', { changeType: 'ODO_BACK' });
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(1)}'`);
    assert.strictEqual(trip.status, 'COMPLETED');
    assert.strictEqual(trip.startMileage, 45000);
    assert.strictEqual(trip.endMileage, 45080);
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(1)}'`);
    assert.strictEqual(a.activeLegId, before.activeLegId, 'same leg updated in place');
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${a.activeLegId}'`);
    assert.strictEqual(leg.status, 'COMPLETED');
    assert.strictEqual(leg.endOdoKm, 45080);
    assert.strictEqual(trip.legId, leg.id);
    const logs = await q(`SELECT "changeType" FROM "trip_change_logs" WHERE "requestId" = '${R(1)}' ORDER BY "createdAt"`);
    assert.strictEqual(logs.length, 2, 'creation + one status change only');
    assert.strictEqual(logs[1].changeType, 'ODO_BACK');
  });

  await test('helper reads the assignment source row, not a stale leg through the read overlay', async () => {
    const legId = (await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(1)}'`)).activeLegId;
    await client.$executeRawUnsafe(
      `UPDATE "car_trip_legs" SET "startOdoKm" = 1, "endOdoKm" = 2 WHERE id = '${legId}'`);
    await client.$executeRawUnsafe(
      `UPDATE "car_assignments" SET "startOdoKm" = 45090, "endOdoKm" = 45080 WHERE id = '${A(1)}'`);
    const fresh = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      bf.installLegReadMiddleware(fresh, { cacheMs: 0 });
      await syncTripMirror(fresh, A(1), 'READY');
      const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(1)}'`);
      assert.strictEqual(trip.startMileage, 45090, 'trip mirror uses assignment source value');
      const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${legId}'`);
      assert.strictEqual(leg.startOdoKm, 45090, 'leg synced from assignment source value');
      assert.strictEqual(leg.endOdoKm, 45080);
      assert.strictEqual(trip.status, 'COMPLETED', 'correction did not reopen the completed trip');
    } finally {
      await fresh.$disconnect();
    }
  });

  await test('root client with read middleware: BACK reads the fresh assignment reading, not the stale leg', async () => {
    // Reproduces the combined-back refresh: assignment got a newer return reading
    // while the active leg still carries the old one; the helper must close the
    // trip mirror and update the leg from the assignment source row.
    await client.$executeRawUnsafe(
      `UPDATE "car_assignments" SET "endOdoKm" = 45100, "endOdoAt" = '2026-12-20T06:00:00Z' WHERE id = '${A(1)}'`);
    const legId = (await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(1)}'`)).activeLegId;
    const fresh = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    try {
      bf.installLegReadMiddleware(fresh, { cacheMs: 0 });
      await syncTripMirror(fresh, A(1), 'BACK', { changeType: 'BACK_CONVOY' });
      const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(1)}'`);
      assert.strictEqual(trip.status, 'COMPLETED');
      assert.strictEqual(trip.endMileage, 45100, 'trip mirror uses assignment source end reading');
      assert.strictEqual(trip.startMileage, 45090);
      const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${legId}'`);
      assert.strictEqual(leg.endOdoKm, 45100, 'leg synced from assignment source end reading');
    } finally {
      await fresh.$disconnect();
    }
  });

  await test('flag on: leg still syncs when the trip mirror skips (BACK with no start reading anywhere)', async () => {
    await syncTripMirror(client, A(3), 'BACK');
    const trip = await one(`SELECT * FROM "car_trips" WHERE "assignmentId" = '${A(3)}'`);
    assert.strictEqual(trip, undefined, 'no COMPLETED trip invented without a start mileage');
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id = '${A(3)}'`);
    assert.ok(a.activeLegId, 'leg created even when mirror skipped');
    const leg = await one(`SELECT * FROM "car_trip_legs" WHERE id = '${a.activeLegId}'`);
    assert.strictEqual(leg.status, 'BACK_AT_OFFICE');
    assert.strictEqual(leg.endOdoKm, 46000);
  });

  await test('clearPendingOdometer uses Prisma updateMany inside the tx (no raw UPDATE)', async () => {
    const requestId = R(99);
    const assignmentId = A(99);
    const row = {
      assignmentId, pendingOdoStage: 'READY', pendingOdoPhoto: 'p.jpg', pendingOdoKm: 341250,
      pendingOdoAt: new Date('2026-12-22T10:00:00Z'), startOdoKm: null, startOdoAt: null,
      startOdoPhoto: null, driverArrivedAt: null, endOdoKm: null, endOdoAt: null,
      driverBackAtOfficeAt: null, tripExists: false,
    };
    const calls: any[] = [];
    const audits: any[] = [];
    const tx: any = {
      $queryRaw: async () => [row],
      $executeRaw: async () => { throw new Error('raw UPDATE must not be used'); },
      carAssignment: {
        updateMany: async (args: any) => { calls.push(args); return { count: 1 }; },
      },
    };
    const prisma: any = {
      $transaction: async (fn: any) => fn(tx),
      systemSetting: { findUnique: async () => ({ value: '0' }) },
    };
    const audit: any = { log: async (entry: any) => { audits.push(entry); } };
    const telegram: any = { discardPendingOdo: async () => undefined };
    const svc: any = new CarsService(
      prisma, {} as any, {} as any, {} as any, audit, telegram, {} as any, { publish: () => undefined } as any,
    );
    const res = await svc.clearPendingOdometer(requestId, '  Car did not leave  ', { userId: U, username: 'admin1' });
    assert.deepStrictEqual(res, { id: assignmentId, cleared: true });
    assert.strictEqual(calls.length, 1, 'Prisma updateMany called once');
    assert.strictEqual(calls[0].where.id, assignmentId);
    assert.strictEqual(calls[0].where.pendingOdoStage, 'READY');
    assert.strictEqual(calls[0].where.releasedAt, null);
    assert.strictEqual(calls[0].data.pendingOdoStage, null);
    assert.strictEqual(calls[0].data.pendingOdoPhoto, null);
    assert.strictEqual(calls[0].data.pendingOdoFileId, null);
    assert.strictEqual(calls[0].data.pendingOdoKm, null);
    assert.strictEqual(calls[0].data.pendingOdoAt, null);
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].action, 'CAR_ODOMETER_PENDING_CLEARED');
  });

  await test('clearPendingOdometer real DB clears assignment + active leg in one tx (flag on)', async () => {
    await bf.syncLegForAssignment(client, A(4), { actorId: U, actorName: 'admin1' });
    const before = await client.carAssignment.findUnique({ where: { id: A(4) } });
    assert.ok(before.activeLegId, 'leg created for pending row');
    const beforeLeg = await client.carTripLeg.findUnique({ where: { id: before.activeLegId } });
    assert.strictEqual(beforeLeg.pendingOdoStage, 'READY');
    assert.strictEqual(beforeLeg.pendingOdoKm, 341250);

    const audits: any[] = [];
    const discarded: any[] = [];
    const svc: any = new CarsService(
      client as any, {} as any, {} as any, {} as any,
      { log: async (entry: any) => { audits.push(entry); } } as any,
      { discardPendingOdo: async (...args: any[]) => { discarded.push(args); } } as any,
      {} as any, { publish: () => undefined } as any,
    );
    const res = await svc.clearPendingOdometer(R(4), 'Car did not leave', { userId: U, username: 'admin1' });
    assert.deepStrictEqual(res, { id: A(4), cleared: true });
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].action, 'CAR_ODOMETER_PENDING_CLEARED');
    assert.strictEqual(discarded.length, 1);

    const after = await client.carAssignment.findUnique({ where: { id: A(4) } });
    assert.strictEqual(after.activeLegId, before.activeLegId, 'active leg pointer kept');
    for (const f of ['pendingOdoStage', 'pendingOdoPhoto', 'pendingOdoFileId', 'pendingOdoKm', 'pendingOdoAt']) {
      assert.strictEqual(after[f], null, `assignment.${f} cleared`);
    }
    const leg = await client.carTripLeg.findUnique({ where: { id: before.activeLegId } });
    for (const f of ['pendingOdoStage', 'pendingOdoPhoto', 'pendingOdoFileId', 'pendingOdoKm', 'pendingOdoAt']) {
      assert.strictEqual(leg[f], null, `leg.${f} synced to null`);
    }
    assert.strictEqual(leg.status, 'ASSIGNED');
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trips" WHERE "assignmentId" = '${A(4)}'`), 0);
    let conflict: any = null;
    try {
      await svc.clearPendingOdometer(R(4), 'Second clear', { userId: U, username: 'admin1' });
    } catch (e: any) {
      conflict = e;
    }
    assert.ok(conflict && conflict.getStatus() === 409, 'second clear refused');
    assert.strictEqual(conflict.getResponse().code, 'ODO_PENDING_NOT_READY');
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
      await c2.$executeRawUnsafe(`DELETE FROM "request_documents" WHERE "docNumber" LIKE 'PHASE1SYNC-%'`);
      await c2.$executeRawUnsafe(`DELETE FROM "drivers" WHERE id = '${D1}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "vehicles" WHERE id = '${V1}'`);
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
