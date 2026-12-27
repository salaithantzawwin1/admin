/**
 * Plan §21 Q19 — REAL Postgres two-session race test for the live-share row lock.
 *
 * The fake-Prisma suite (car-live-share.test.ts) proves the re-check order but
 * cannot prove a second session really waits on Postgres. This suite runs the
 * REAL CarsService against a throwaway database built from the same migrations
 * and checks two races with separate connections:
 *
 *  1. Two admins join the same solo live trip (A) at the same time.
 *     Session 1 holds `FOR UPDATE OF a, r`; session 2 must block until session 1
 *     commits, then reuse the SAME sharedTripId (one group, one ride).
 *  2. A return transaction holds the row lock and marks A back at office while
 *     a live join is waiting on that lock. The join's pre-check saw A live; the
 *     in-transaction re-check after the lock must refuse it (no B assignment).
 *
 * Database resolution mirrors announcement-mine-db.test.ts:
 *  - DATABASE_URL set: use as-is and clean up our rows.
 *  - TEST_PG_URL set (deploy gate): create/drop own throwaway DB on that server.
 *  - Neither: fall back to the ams-test-db container through docker exec.
 * With no database the suite SKIPS (exit 0) unless MINE_DB_REQUIRED=1 (or
 * CAR_LIVE_DB_REQUIRED=1), when a missing/failed database or an incomplete run
 * is a FAILURE (exit 1) — the deploy gate fails closed.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/car-live-share-lock-db.test.ts
 */
const assert = require('assert');
const { execSync } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { CarsService } = require('../src/cars/cars.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  ok ' + name); })
    .catch((e: unknown) => { failures.push(name + ': ' + (e instanceof Error ? e.message : String(e))); console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.message : e)); });
}

const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1' || process.env.CAR_LIVE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 2;
function skipOrFail(reason: string): void {
  if (DB_REQUIRED) {
    console.error('  FAIL real database required but unavailable: ' + reason);
    console.log('\n0 passed, 1 failed (required database missing)');
    process.exit(1);
  }
  console.log('  SKIP — ' + reason + '; real-DB suite not run');
  console.log('\n0 passed, 0 failed (skipped)');
}

const U = (n: number) => '00000000-0000-4000-8000-00000000c0' + String(n).padStart(2, '0');
const ADMIN = U(1);
const REQ_A = U(2);
const REQ_B1 = U(3);
const REQ_B2 = U(4);
const REQ_B3 = U(5);
const DRIVER = U(10);
const VEHICLE = U(11);
const DOC_A = U(21);
const DOC_B1 = U(22);
const DOC_B2 = U(23);
const DOC_B3 = U(24);
const CR_A = U(31);
const CR_B1 = U(32);
const CR_B2 = U(33);
const CR_B3 = U(34);
const ASSIGN_A = U(41);
const ALL_DOCS = [DOC_A, DOC_B1, DOC_B2, DOC_B3];
const ALL_USERS = [ADMIN, REQ_A, REQ_B1, REQ_B2, REQ_B3];
const RUN = 'car-live-lock-' + process.pid;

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Prisma client proxy whose interactive transactions expose hooks around the
 * FOR UPDATE query: `onLock` fires just before the query is sent, `afterLock`
 * runs after Postgres granted the lock and BEFORE the service continues. This
 * lets the test hold session 1's lock open while session 2 enters the same tx.
 */
function makeClient(base: any, hooks: { onLock?: () => void; afterLock?: () => Promise<void> | void }) {
  const wrapTx = (tx: any) => new Proxy(tx, {
    get(t: any, p: string | symbol) {
      if (p === '$queryRaw') {
        return async (...args: any[]) => {
          hooks.onLock?.();
          const res = await t.$queryRaw(...args);
          if (hooks.afterLock) await hooks.afterLock();
          return res;
        };
      }
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return new Proxy(base, {
    get(t: any, p: string | symbol) {
      if (p === '$transaction') {
        return (arg: any, opts?: any) => {
          if (typeof arg === 'function') return t.$transaction((tx: any) => arg(wrapTx(tx)), opts);
          return t.$transaction(arg, opts);
        };
      }
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

function makeService(client: any, mocks: any) {
  return new CarsService(
    client,
    { forUser: async () => ['cars.assign'] },
    {},
    mocks.notifications,
    mocks.audit,
    mocks.telegram,
    mocks.timetable,
    mocks.events,
  );
}

async function main() {
  console.log('live-share row lock — real Postgres two-session race');

  let dbUrl: string | null = process.env.DATABASE_URL || null;
  let ownDb = false;
  // TEST_PG_URL names the SERVER/base database. NEVER touch that database
  // itself: create our OWN throwaway DB beside it, migrate it, then drop it.
  if (!dbUrl && process.env.TEST_PG_URL) {
    const base = process.env.TEST_PG_URL.slice(0, process.env.TEST_PG_URL.lastIndexOf('/'));
    dbUrl = base + '/ams_live_lock_' + process.pid;
    ownDb = true;
  }
  if (!dbUrl) {
    dbUrl = pgUrlFromDocker();
    if (dbUrl) ownDb = true;
  }
  if (!dbUrl) {
    skipOrFail('no DATABASE_URL / TEST_PG_URL and no ams-test-db reachable');
    return;
  }

  let client: any;
  try {
    if (ownDb) {
      const base = dbUrl.slice(0, dbUrl.lastIndexOf('/'));
      const dbName = dbUrl.slice(dbUrl.lastIndexOf('/') + 1).split('?')[0] || `ams_test_${process.pid}`;
      const setup = new PrismaClient({ datasources: { db: { url: base + '/postgres' } } });
      await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await setup.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      await setup.$disconnect();
      // Schema from the same migrations the app deploys with.
      const cli = [process.cwd() + '/node_modules/.bin/prisma', 'node_modules/.bin/prisma', '/app/node_modules/.bin/prisma']
        .find((f) => require('fs').existsSync(f));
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

  const now = new Date();
  const ago = (m: number) => new Date(now.getTime() - m * 60000);
  const ahead = (m: number) => new Date(now.getTime() + m * 60000);

  const notifications = {
    notify: async () => ({}),
    notifyMany: async () => [],
    driverTemplates: async () => DEFAULT_DRIVER_TEMPLATES,
  };
  const audit = { log: async () => ({}) };
  const telegram = {
    sendAssignment: async () => true,
    repaintDriverCards: async () => undefined,
    sendRequesterEtaCard: async () => true,
    forgetOdometer: () => undefined,
  };
  const timetable = { fleetBufferMinutes: async () => 30 };
  const events = { publish: () => undefined };
  const mocks = { notifications, audit, telegram, timetable, events };

  const seedDoc = async (id: string, docNumber: string, requesterId: string, status: string) => {
    await client.requestDocument.create({
      data: {
        id, docNumber, docType: 'CAR_REQUEST', title: 'Live share lock test ' + docNumber,
        status, requesterId,
      },
    });
  };
  const seedCarRequest = async (
    id: string, requestId: string, over: Record<string, any>,
  ) => {
    await client.carRequest.create({
      data: {
        id, requestId, destination: 'Test Destination', pickupLocation: 'Head Office',
        timeSlot: 'FULL_DAY', status: over.status ?? 'APPROVED',
        startDate: over.startDate, endDate: over.endDate,
        passengers: 2, driverRequired: true,
        vehicleId: over.vehicleId ?? null, driverId: over.driverId ?? null,
      },
    });
  };

  const cleanup = async () => {
    await client.carAssignment.deleteMany({ where: { requestId: { in: ALL_DOCS } } }).catch(() => {});
    await client.carRequest.deleteMany({ where: { requestId: { in: ALL_DOCS } } }).catch(() => {});
    await client.requestDocument.deleteMany({ where: { id: { in: ALL_DOCS } } }).catch(() => {});
    await client.driver.deleteMany({ where: { id: DRIVER } }).catch(() => {});
    await client.vehicle.deleteMany({ where: { id: VEHICLE } }).catch(() => {});
    await client.user.deleteMany({ where: { id: { in: ALL_USERS } } }).catch(() => {});
  };

  try {
    await cleanup();
    for (const [id, name] of [[ADMIN, 'admin'], [REQ_A, 'req-a'], [REQ_B1, 'req-b1'], [REQ_B2, 'req-b2'], [REQ_B3, 'req-b3']] as const) {
      await client.user.create({ data: { id, username: `${RUN}-${name}`, passwordHash: 'x', fullName: name } });
    }
    await client.driver.create({ data: { id: DRIVER, name: 'Lock Test Driver', status: 'ON_TRIP' } });
    await client.vehicle.create({
      data: {
        id: VEHICLE, vehicleNo: 'LOCK-' + String(process.pid).slice(-5),
        vehicleType: 'SEDAN', brandModel: 'Test Car', capacity: 4,
        status: 'IN_USE', currentMileage: 341000,
      },
    });

    // A — solo live trip: departed, car on the road (planned end already past).
    await seedDoc(DOC_A, 'CAR-LIVE-A', REQ_A, 'IN_PROGRESS');
    await seedCarRequest(CR_A, DOC_A, {
      status: 'IN_PROGRESS', startDate: ago(180), endDate: ago(90),
      vehicleId: VEHICLE, driverId: DRIVER,
    });
    await client.carAssignment.create({
      data: {
        id: ASSIGN_A, requestId: DOC_A, carRequestId: CR_A,
        vehicleId: VEHICLE, driverId: DRIVER, assignedById: ADMIN,
        driverNotedAt: ago(170), driverArrivedAt: ago(160), departedAt: ago(150),
        startOdoKm: 341890, startOdoPhoto: 'start-photo.jpg', startOdoAt: ago(161),
      },
    });

    // B1/B2/B3 — APPROVED, open overlapping windows, no assignment yet.
    await seedDoc(DOC_B1, 'CAR-LIVE-B1', REQ_B1, 'APPROVED');
    await seedCarRequest(CR_B1, DOC_B1, { startDate: ahead(10), endDate: ahead(120) });
    await seedDoc(DOC_B2, 'CAR-LIVE-B2', REQ_B2, 'APPROVED');
    await seedCarRequest(CR_B2, DOC_B2, { startDate: ahead(10), endDate: ahead(120) });
    await seedDoc(DOC_B3, 'CAR-LIVE-B3', REQ_B3, 'APPROVED');
    await seedCarRequest(CR_B3, DOC_B3, { startDate: ahead(10), endDate: ahead(120) });

    const actor = { userId: ADMIN, username: 'admin' };
    const joinArgs = (bId: string) => ({ vehicleId: VEHICLE, driverId: DRIVER, share: true, shareWithRequestId: DOC_A });

    await test('session 2 blocks on FOR UPDATE until session 1 commits, then both joins share ONE group', async () => {
      let p1LockedResolve!: () => void;
      const p1Locked = new Promise<void>((r) => { p1LockedResolve = r; });
      let releaseP1!: () => void;
      const releaseP1P = new Promise<void>((r) => { releaseP1 = r; });
      const c1 = makeClient(client, {
        afterLock: async () => { p1LockedResolve(); await releaseP1P; },
      });

      let p2TriedResolve!: () => void;
      const p2Tried = new Promise<void>((r) => { p2TriedResolve = r; });
      const c2 = makeClient(client, { onLock: () => p2TriedResolve() });

      const svc1 = makeService(c1, mocks);
      const svc2 = makeService(c2, mocks);

      let p1Done = false;
      let p2Done = false;
      let err1: any = null;
      let err2: any = null;
      const p1 = svc1.assign(DOC_B1, joinArgs(DOC_B1), actor).then(
        (r: any) => { p1Done = true; return r; },
        (e: any) => { p1Done = true; err1 = e; return null; },
      );
      await p1Locked; // session 1 holds FOR UPDATE OF a, r and is paused before commit

      const p2 = svc2.assign(DOC_B2, joinArgs(DOC_B2), actor).then(
        (r: any) => { p2Done = true; return r; },
        (e: any) => { p2Done = true; err2 = e; return null; },
      );
      await p2Tried; // session 2 sent its own FOR UPDATE and must wait on session 1
      await sleep(300);
      assert.strictEqual(p2Done, false, 'session 2 must block on the row lock while session 1 holds it');
      assert.strictEqual(err2, null, 'session 2 must not finish early with an error');

      releaseP1();
      await Promise.all([p1, p2]);
      assert.strictEqual(err1, null, 'session 1 join succeeds: ' + (err1?.message ?? ''));
      assert.strictEqual(err2, null, 'session 2 join succeeds after the lock: ' + (err2?.message ?? ''));

      const docA = await client.requestDocument.findUnique({ where: { id: DOC_A }, include: { carRequest: true } });
      const b1 = await client.carRequest.findUnique({ where: { requestId: DOC_B1 } });
      const b2 = await client.carRequest.findUnique({ where: { requestId: DOC_B2 } });
      const aAssign = await client.carAssignment.findUnique({ where: { requestId: DOC_A } });
      const a1 = await client.carAssignment.findUnique({ where: { requestId: DOC_B1 } });
      const a2 = await client.carAssignment.findUnique({ where: { requestId: DOC_B2 } });

      const group = docA?.carRequest?.sharedTripId;
      assert.match(String(group), /^[0-9a-f-]{36}$/, 'solo trip A got a shared group id');
      assert.strictEqual(b1?.sharedTripId, group, 'B1 joined the group');
      assert.strictEqual(b2?.sharedTripId, group, 'B2 reused the SAME group (not a second one)');
      assert.ok(a1 && a2, 'both joining assignments exist');
      assert.strictEqual(a1.startOdoKm, 341890, 'B1 inherits A start odometer');
      assert.strictEqual(a2.startOdoKm, 341890, 'B2 inherits A start odometer');
      assert.strictEqual(a1.departedAt?.getTime(), aAssign?.departedAt?.getTime(), 'B1 inherits A departedAt');
      assert.strictEqual(a2.departedAt?.getTime(), aAssign?.departedAt?.getTime(), 'B2 inherits A departedAt');
      assert.strictEqual(a1.vehicleId, VEHICLE);
    });

    await test('an uncommitted return holds the lock: join waits, then in-tx re-check refuses (no assignment)', async () => {
      let returnUpdatedResolve!: () => void;
      const returnUpdated = new Promise<void>((r) => { returnUpdatedResolve = r; });
      let releaseReturn!: () => void;
      const releaseReturnP = new Promise<void>((r) => { releaseReturn = r; });
      const returnBackAt = new Date();

      // Separate session: update A's assignment row (row lock held until commit)
      // and keep the transaction open while the join tries to lock the same row.
      const retP = client.$transaction(async (tx: any) => {
        await tx.carAssignment.update({
          where: { requestId: DOC_A },
          data: { driverBackAtOfficeAt: returnBackAt, endOdoKm: 341990, endOdoAt: returnBackAt },
        });
        returnUpdatedResolve();
        await releaseReturnP;
      });
      await returnUpdated;

      let joinTriedResolve!: () => void;
      const joinTried = new Promise<void>((r) => { joinTriedResolve = r; });
      const c3 = makeClient(client, { onLock: () => joinTriedResolve() });
      const svc3 = makeService(c3, mocks);

      let joinOutcome: { ok: boolean; err?: any } | null = null;
      const joinP = svc3.assign(DOC_B3, joinArgs(DOC_B3), actor).then(
        () => { joinOutcome = { ok: true }; return joinOutcome; },
        (e: any) => { joinOutcome = { ok: false, err: e }; return joinOutcome; },
      );
      await joinTried; // pre-check already saw A live; now waiting on the return tx's row lock
      await sleep(300);
      assert.strictEqual(joinOutcome, null, 'join must wait while the return transaction holds the row lock');

      releaseReturn();
      await retP;
      const out = await joinP;
      assert.ok(out && out.ok === false, 'join is refused after the return commits');
      assert.match(String(out?.err?.message ?? ''), /no longer live/, 'refusal names the returned partner');

      // A really returned and was committed.
      const aAfter = await client.carAssignment.findUnique({ where: { requestId: DOC_A } });
      assert.strictEqual(aAfter?.driverBackAtOfficeAt?.getTime(), returnBackAt.getTime(), 'return committed');
      // B3 got nothing: no assignment, no group stamp, still APPROVED.
      assert.strictEqual(await client.carAssignment.findUnique({ where: { requestId: DOC_B3 } }), null, 'no B3 assignment');
      const b3 = await client.carRequest.findUnique({ where: { requestId: DOC_B3 } });
      assert.strictEqual(b3?.sharedTripId, null, 'no shared group stamped on B3');
      assert.strictEqual(b3?.vehicleId, null, 'B3 has no vehicle linked');
      const docB3 = await client.requestDocument.findUnique({ where: { id: DOC_B3 } });
      assert.strictEqual(docB3?.status, 'APPROVED', 'B3 stays APPROVED');
    });
  } catch (e: any) {
    failures.push('seed/setup: ' + (e?.message ?? e));
    console.error('  FAIL seed/setup\n    ' + (e?.stack ?? e));
  } finally {
    await cleanup();
    await client.$disconnect().catch(() => {});
    if (ownDb) {
      try {
        const base = dbUrl!.slice(0, dbUrl!.lastIndexOf('/'));
        const dbName = dbUrl!.slice(dbUrl!.lastIndexOf('/') + 1).split('?')[0] || `ams_test_${process.pid}`;
        const setup = new PrismaClient({ datasources: { db: { url: base + '/postgres' } } });
        await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await setup.$disconnect();
      } catch { /* best effort */ }
    }
  }

  if (DB_REQUIRED && failures.length === 0 && passed !== EXPECTED_TESTS) {
    failures.push(`expected ${EXPECTED_TESTS} tests to run, ran ${passed}`);
    console.error(`  FAIL required suite ran ${passed} of ${EXPECTED_TESTS} tests`);
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
