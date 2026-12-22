/**
 * Dashboard odometer alerts — real-database counts + permission guard.
 *
 * Runs the REAL `OdometerIssuesService` against a throwaway Postgres built from
 * the same Prisma migrations the app deploys with, so the raw SQL in both
 * summary queries is exercised (count rules, casts and audit joins).
 *
 * Also exercises the REAL `PermissionsGuard` on both controller routes:
 * `cars.assign` opens only the car count, `ferry.manage` only the ferry count,
 * and a signed-in caller with neither gets 403 (`ForbiddenException`).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odometer-issues.test.ts
 */
require('reflect-metadata');
const assert = require('assert');
const { execSync } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { ForbiddenException } = require('@nestjs/common');
const { OdometerIssuesService } = require('../src/cars/odometer-issues.service');
const { OdometerIssuesController } = require('../src/cars/odometer-issues.controller');
const { WorkflowService } = require('../src/workflow/workflow.service');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');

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
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.message : e));
    });
}

// The deploy gate sets MINE_DB_REQUIRED=1 for full runs; keep the same
// fail-closed switch so this real-DB suite cannot silently skip there.
const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 9;

const U = '00000000-0000-4000-8000-00000000c001';
const V = '00000000-0000-4000-8000-00000000c002';
const D = '00000000-0000-4000-8000-00000000c003';
const docs: string[] = [];
const assignments: string[] = [];
const auditIds: string[] = [];
const ferryIds: string[] = [];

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
  } catch {
    return null;
  }
}

async function main() {
  console.log('dashboard odometer issue alerts — permissions + real database');

  // ------------------------------------------------------------ permission guard
  const controller: any = new OdometerIssuesController({} as any);
  const reflector = {
    getAllAndOverride: (key: string, targets: any[]) => {
      for (const t of targets) {
        const v = Reflect.getMetadata(key, t);
        if (v) return v;
      }
      return undefined;
    },
  };
  const ctx = (handler: string, user: any = { id: 'u-1' }) =>
    ({
      getHandler: () => controller[handler],
      getClass: () => OdometerIssuesController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as any;
  const guardFor = (perms: string[]) =>
    new PermissionsGuard(reflector as any, { forUser: async () => perms } as any);

  await test('each route declares its own permission', () => {
    assert.deepStrictEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, controller.car),
      [PERMISSIONS.CARS_ASSIGN],
    );
    assert.deepStrictEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, controller.ferry),
      [PERMISSIONS.FERRY_MANAGE],
    );
  });

  await test('a signed-in caller without the permission gets 403 on both routes', async () => {
    const guard = guardFor(['fleet.read']);
    for (const h of ['car', 'ferry']) {
      await assert.rejects(
        () => guard.canActivate(ctx(h)),
        (e: any) => e instanceof ForbiddenException && e.getStatus() === 403,
        `${h} must refuse a caller without its permission`,
      );
    }
  });

  await test('each permission opens only its own route', async () => {
    const carGuard = guardFor([PERMISSIONS.CARS_ASSIGN]);
    assert.strictEqual(await carGuard.canActivate(ctx('car')), true);
    await assert.rejects(
      () => carGuard.canActivate(ctx('ferry')),
      (e: any) => e instanceof ForbiddenException && e.getStatus() === 403,
    );

    const ferryGuard = guardFor([PERMISSIONS.FERRY_MANAGE]);
    assert.strictEqual(await ferryGuard.canActivate(ctx('ferry')), true);
    await assert.rejects(
      () => ferryGuard.canActivate(ctx('car')),
      (e: any) => e instanceof ForbiddenException && e.getStatus() === 403,
    );
  });

  await test('an anonymous caller is refused on both routes', async () => {
    const guard = guardFor([PERMISSIONS.CARS_ASSIGN, PERMISSIONS.FERRY_MANAGE]);
    assert.strictEqual(await guard.canActivate(ctx('car', {})), false);
    assert.strictEqual(await guard.canActivate(ctx('ferry', {})), false);
  });

  // ------------------------------------------------------------ database counts
  let dbUrl: string | null = process.env.DATABASE_URL || process.env.TEST_PG_URL || null;
  let ownDb = !!process.env.TEST_PG_URL && !process.env.DATABASE_URL;
  if (!dbUrl) {
    dbUrl = pgUrlFromDocker();
    if (dbUrl) ownDb = true;
  }
  if (!dbUrl) {
    if (DB_REQUIRED) {
      console.error('  FAIL real database required but unavailable: no DATABASE_URL / TEST_PG_URL');
      console.log(`\n${passed} passed, ${failures.length + 1} failed`);
      process.exit(1);
    }
    console.log('  SKIP — no database available; real-DB count tests not run');
    console.log(`\n${passed} passed, ${failures.length} failed (skipped real-DB counts)`);
    if (failures.length) process.exit(1);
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
      const cli = [process.cwd() + '/node_modules/.bin/prisma', 'node_modules/.bin/prisma', '/app/node_modules/.bin/prisma']
        .find((f) => require('fs').existsSync(f));
      if (!cli) throw new Error('prisma CLI not found under node_modules');
      execSync(`DATABASE_URL="${dbUrl}" "${cli}" migrate deploy --schema prisma/schema.prisma`,
        { cwd: process.cwd(), encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    client = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await client.$connect();
  } catch (e: any) {
    if (DB_REQUIRED) {
      console.error('  FAIL real database not available: ' + (e?.message ?? e));
      console.log(`\n${passed} passed, ${failures.length + 1} failed`);
      process.exit(1);
    }
    console.log('  SKIP — real database not available: ' + (e?.message ?? e));
    console.log(`\n${passed} passed, ${failures.length} failed (skipped real-DB counts)`);
    if (failures.length) process.exit(1);
    return;
  }

  const doc = async (id: string, status: string, daysAgo = 0) => {
    docs.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO request_documents (id, "docNumber", "docType", title, status, "requesterId", "createdAt", "updatedAt")
       VALUES ('${id}', 'ODO-TEST-${id.slice(-4)}', 'CAR_REQUEST', 'Odo test', '${status}', '${U}', now() - interval '${daysAgo} days', now())`,
    );
  };
  const assign = async (
    id: string,
    docId: string,
    values: { start?: number | null; end?: number | null; pending?: string | null; assignedDaysAgo?: number; released?: boolean },
  ) => {
    assignments.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO car_assignments (id, "requestId", "vehicleId", "assignedById", "startOdoKm", "endOdoKm", "pendingOdoStage", "assignedAt", "releasedAt")
       VALUES ('${id}', '${docId}', '${V}', '${U}', ${values.start ?? null}, ${values.end ?? null}, ${values.pending ? `'${values.pending}'` : 'null'}, now() - interval '${values.assignedDaysAgo ?? 0} days', ${values.released ? 'now()' : 'null'})`,
    );
  };
  const carRequestRow = async (id: string, docId: string, startSql: string, endSql: string) => {
    await client.$executeRawUnsafe(
      `INSERT INTO car_requests (id, "requestId", destination, "startDate", "endDate", status, "updatedAt")
       VALUES ('${id}', '${docId}', 'Odo test', ${startSql}, ${endSql}, 'IN_PROGRESS', now())`,
    );
  };
  const trip = async (id: string, assignmentId: string, status: string, startMileage: number | null) => {
    await client.$executeRawUnsafe(
      `INSERT INTO car_trips (id, "assignmentId", status, "startMileage", "startedAt", "createdAt", "updatedAt")
       VALUES ('${id}', '${assignmentId}', '${status}', ${startMileage ?? null}, ${startMileage != null ? 'now()' : 'null'}, now(), now())`,
    );
  };
  const audit = async (id: string, docId: string, action: string, stage: string, at: string) => {
    auditIds.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO audit_logs (id, action, module, "recordId", "newValue", "createdAt")
       VALUES ('${id}', '${action}', 'CARS', '${docId}', '{"stage":"${stage}"}'::jsonb, '${at}')`,
    );
  };
  const ferry = async (
    id: string,
    values: {
      status: string;
      start?: number | null;
      end?: number | null;
      rejectedStage?: string | null;
      resolvedAt?: string | null;
      startedDaysAgo?: number;
      endedDaysAgo?: number | null;
    },
  ) => {
    ferryIds.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO ferry_trips (id, "driverId", "vehicleId", status, "startedAt", "endedAt", "startOdoKm", "endOdoKm", "rejectedOdoStage", "rejectedOdoResolvedAt", "updatedAt")
       VALUES ('${id}', '${D}', '${V}', '${values.status}', now() - interval '${values.startedDaysAgo ?? 0} days', ${values.endedDaysAgo == null ? 'null' : `now() - interval '${values.endedDaysAgo} days'`}, ${values.start ?? null}, ${values.end ?? null}, ${values.rejectedStage ? `'${values.rejectedStage}'` : 'null'}, ${values.resolvedAt ? `'${values.resolvedAt}'` : 'null'}, now())`,
    );
  };

  const cleanup = async () => {
    const del = async (fn: () => Promise<unknown>) => {
      try { await fn(); } catch { /* best effort */ }
    };
    await del(() => client.auditLog.deleteMany({ where: { id: { in: auditIds } } }));
    await del(() => client.carAssignment.deleteMany({ where: { id: { in: assignments } } }));
    await del(() => client.ferryTrip.deleteMany({ where: { id: { in: ferryIds } } }));
    await del(() => client.requestDocument.deleteMany({ where: { id: { in: docs } } }));
    await del(() => client.user.deleteMany({ where: { id: U } }));
    await del(() => client.driver.deleteMany({ where: { id: D } }));
    await del(() => client.vehicle.deleteMany({ where: { id: V } }));
  };

  const svc: any = new OdometerIssuesService(client);
  try {
    // Remove any leftovers from an interrupted shared-DB run.
    await cleanup();

    await client.$executeRawUnsafe(
      `INSERT INTO users (id, username, "passwordHash", "fullName", "updatedAt")
       VALUES ('${U}', 'odo-test-user', 'x', 'Odo Test', now())`,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO vehicles (id, "vehicleNo", "brandModel", "updatedAt")
       VALUES ('${V}', 'ODO-TEST-1', 'Test', now())`,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO drivers (id, name, "updatedAt")
       VALUES ('${D}', 'Odo Test Driver', now())`,
    );

    // Car fixtures — expected issues: c101 (old), c102 (recent), c103 (old), c107 (recent), c109 (old).
    await doc('00000000-0000-4000-8000-00000000c101', 'COMPLETED', 45);
    await assign('00000000-0000-4000-8000-00000000c201', '00000000-0000-4000-8000-00000000c101', { start: null, end: 1000, assignedDaysAgo: 45 });
    await doc('00000000-0000-4000-8000-00000000c102', 'COMPLETED', 5);
    await assign('00000000-0000-4000-8000-00000000c202', '00000000-0000-4000-8000-00000000c102', { start: 1000, end: null, assignedDaysAgo: 5 });
    await doc('00000000-0000-4000-8000-00000000c103', 'COMPLETED', 45);
    await assign('00000000-0000-4000-8000-00000000c203', '00000000-0000-4000-8000-00000000c103', { start: null, end: null, assignedDaysAgo: 45 });
    await doc('00000000-0000-4000-8000-00000000c104', 'COMPLETED', 5);
    await assign('00000000-0000-4000-8000-00000000c204', '00000000-0000-4000-8000-00000000c104', { start: 1000, end: 1050, assignedDaysAgo: 5 });
    await doc('00000000-0000-4000-8000-00000000c105', 'CANCELLED', 45);
    await assign('00000000-0000-4000-8000-00000000c205', '00000000-0000-4000-8000-00000000c105', { start: null, end: null, assignedDaysAgo: 45 });
    await doc('00000000-0000-4000-8000-00000000c106', 'IN_PROGRESS', 5);
    await assign('00000000-0000-4000-8000-00000000c206', '00000000-0000-4000-8000-00000000c106', { start: null, end: null, assignedDaysAgo: 5 });
    await doc('00000000-0000-4000-8000-00000000c107', 'IN_PROGRESS', 2);
    await assign('00000000-0000-4000-8000-00000000c207', '00000000-0000-4000-8000-00000000c107', { start: null, end: null, pending: 'READY', assignedDaysAgo: 2 });
    await doc('00000000-0000-4000-8000-00000000c108', 'IN_PROGRESS', 2);
    await assign('00000000-0000-4000-8000-00000000c208', '00000000-0000-4000-8000-00000000c108', { start: 1000, end: 1050, pending: 'BACK', assignedDaysAgo: 2 });
    await doc('00000000-0000-4000-8000-00000000c109', 'IN_PROGRESS', 40);
    await assign('00000000-0000-4000-8000-00000000c209', '00000000-0000-4000-8000-00000000c109', { start: null, end: null, assignedDaysAgo: 40 });
    await audit('00000000-0000-4000-8000-00000000c309', '00000000-0000-4000-8000-00000000c109', 'CAR_ODOMETER_REJECTED', 'READY', '2026-12-01T00:00:00Z');
    await audit('00000000-0000-4000-8000-00000000c310', '00000000-0000-4000-8000-00000000c109', 'CAR_ODOMETER_REJECTED', 'READY', '2026-12-01T00:01:00Z');
    await doc('00000000-0000-4000-8000-00000000c110', 'IN_PROGRESS', 5);
    await assign('00000000-0000-4000-8000-00000000c210', '00000000-0000-4000-8000-00000000c110', { start: null, end: null, assignedDaysAgo: 5 });
    await audit('00000000-0000-4000-8000-00000000c311', '00000000-0000-4000-8000-00000000c110', 'CAR_ODOMETER_REJECTED', 'READY', '2026-12-01T00:02:00Z');
    await audit('00000000-0000-4000-8000-00000000c312', '00000000-0000-4000-8000-00000000c110', 'CAR_ODOMETER_RECORDED', 'READY', '2026-12-01T00:03:00Z');
    await doc('00000000-0000-4000-8000-00000000c111', 'IN_PROGRESS', 5);
    await assign('00000000-0000-4000-8000-00000000c211', '00000000-0000-4000-8000-00000000c111', { start: null, end: null, assignedDaysAgo: 5 });
    await audit('00000000-0000-4000-8000-00000000c313', '00000000-0000-4000-8000-00000000c111', 'CAR_ODOMETER_REJECTED', 'BACK', '2026-12-01T00:04:00Z');
    await audit('00000000-0000-4000-8000-00000000c314', '00000000-0000-4000-8000-00000000c111', 'CAR_ODOMETER_CORRECTED', 'BACK', '2026-12-01T00:05:00Z');

    // IN_PROGRESS missing-departure rule fixtures: only a live trip past the
    // 15-minute grace with no start km and no pending capture is counted.
    await doc('00000000-0000-4000-8000-00000000c112', 'IN_PROGRESS', 1);
    await carRequestRow('00000000-0000-4000-8000-00000000c512', '00000000-0000-4000-8000-00000000c112', "now() - interval '1 day'", "now() + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c212', '00000000-0000-4000-8000-00000000c112', { assignedDaysAgo: 1 });
    await doc('00000000-0000-4000-8000-00000000c113', 'IN_PROGRESS', 0);
    await carRequestRow('00000000-0000-4000-8000-00000000c513', '00000000-0000-4000-8000-00000000c113', "now() + interval '1 hour'", "now() + interval '2 hours'");
    await assign('00000000-0000-4000-8000-00000000c213', '00000000-0000-4000-8000-00000000c113', { assignedDaysAgo: 0 });
    await doc('00000000-0000-4000-8000-00000000c114', 'IN_PROGRESS', 1);
    await carRequestRow('00000000-0000-4000-8000-00000000c514', '00000000-0000-4000-8000-00000000c114', "now() - interval '1 day'", "now() + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c214', '00000000-0000-4000-8000-00000000c114', { assignedDaysAgo: 1, released: true });
    await doc('00000000-0000-4000-8000-00000000c115', 'IN_PROGRESS', 1);
    await carRequestRow('00000000-0000-4000-8000-00000000c515', '00000000-0000-4000-8000-00000000c115', "now() - interval '1 day'", "now() + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c215', '00000000-0000-4000-8000-00000000c115', { assignedDaysAgo: 1 });
    await trip('00000000-0000-4000-8000-00000000c615', '00000000-0000-4000-8000-00000000c215', 'STARTED', 1000);
    await doc('00000000-0000-4000-8000-00000000c116', 'IN_PROGRESS', 40);
    await carRequestRow('00000000-0000-4000-8000-00000000c516', '00000000-0000-4000-8000-00000000c116', "now() - interval '40 days'", "now() - interval '40 days' + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c216', '00000000-0000-4000-8000-00000000c116', { assignedDaysAgo: 40 });
    await doc('00000000-0000-4000-8000-00000000c117', 'IN_PROGRESS', 0);
    await carRequestRow('00000000-0000-4000-8000-00000000c517', '00000000-0000-4000-8000-00000000c117', "now() - interval '10 minutes'", "now() + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c217', '00000000-0000-4000-8000-00000000c117', { assignedDaysAgo: 0 });
    await doc('00000000-0000-4000-8000-00000000c118', 'IN_PROGRESS', 0);
    await carRequestRow('00000000-0000-4000-8000-00000000c518', '00000000-0000-4000-8000-00000000c118', "now() - interval '20 minutes'", "now() + interval '1 hour'");
    await assign('00000000-0000-4000-8000-00000000c218', '00000000-0000-4000-8000-00000000c118', { assignedDaysAgo: 0 });

    // Ferry fixtures — expected issues: f402, f403, f405, f407, f410 = 5.
    // Only one OPEN trip per driver/vehicle is allowed by the schema; f405 is
    // the single OPEN row, and the unresolved-rejection case is CLOSED with
    // both readings present so it isolates the rejection rule.
    await ferry('00000000-0000-4000-8000-00000000c401', { status: 'CLOSED', start: 1000, end: 1050, startedDaysAgo: 5, endedDaysAgo: 4 });
    await ferry('00000000-0000-4000-8000-00000000c402', { status: 'CLOSED', start: 1000, end: null, startedDaysAgo: 6, endedDaysAgo: 5 });
    await ferry('00000000-0000-4000-8000-00000000c403', { status: 'CLOSED', start: null, end: 1050, startedDaysAgo: 45, endedDaysAgo: 44 });
    await ferry('00000000-0000-4000-8000-00000000c404', { status: 'CANCELLED', start: null, end: null, startedDaysAgo: 45, endedDaysAgo: 44 });
    await ferry('00000000-0000-4000-8000-00000000c405', { status: 'OPEN', start: null, end: null, startedDaysAgo: 2, endedDaysAgo: null });
    await ferry('00000000-0000-4000-8000-00000000c407', { status: 'CLOSED', start: 1000, end: 1050, rejectedStage: 'END', startedDaysAgo: 40, endedDaysAgo: 39 });
    await ferry('00000000-0000-4000-8000-00000000c408', { status: 'CLOSED', start: 1000, end: 1050, rejectedStage: 'END', resolvedAt: '2026-12-01T01:00:00Z', startedDaysAgo: 5, endedDaysAgo: 4 });
    await ferry('00000000-0000-4000-8000-00000000c409', { status: 'CANCELLED', start: 1000, end: null, rejectedStage: 'END', startedDaysAgo: 45, endedDaysAgo: 44 });
    await ferry('00000000-0000-4000-8000-00000000c410', { status: 'CLOSED', start: null, end: null, startedDaysAgo: 50, endedDaysAgo: 49 });

    const carResult = await svc.carSummary();
    const ferryResult = await svc.ferrySummary();
    const noop = async () => undefined;
    const wf: any = new WorkflowService(
      client,
      {} as any,
      { notifyMany: noop, notify: noop } as any,
      { log: noop } as any,
      { publish: () => undefined } as any,
    );
    const listedRecent = await wf.list(
      { page: 1, pageSize: 10, docType: 'CAR_REQUEST', odometerIssue: 'recent' },
      { userId: U, username: 'odo-test' },
    );
    const listedRecentOne = await wf.list(
      { page: 1, pageSize: 10, docType: 'CAR_REQUEST', odometerIssue: '1' },
      { userId: U, username: 'odo-test' },
    );
    const listedOlder = await wf.list(
      { page: 1, pageSize: 10, docType: 'CAR_REQUEST', odometerIssue: 'older' },
      { userId: U, username: 'odo-test' },
    );

    await test('carSummary counts only unresolved car-trip odometer issues (recent + older)', () => {
      assert.deepStrictEqual(carResult, { count: 4, olderCount: 4 });
    });

    await test('IN_PROGRESS missing-departure rule catches only live trips past the grace window', () => {
      const ids = (rows: any[]) => rows.map((i: any) => i.id);
      const id = (s: string) => '00000000-0000-4000-8000-00000000' + s;
      const recent = ids(listedRecent.items);
      const older = ids(listedOlder.items);
      assert.ok(recent.includes(id('c112')), 'past-start live trip is counted');
      assert.ok(recent.includes(id('c118')), '20 minutes past start is counted');
      assert.ok(!recent.includes(id('c113')), 'future booking is not counted');
      assert.ok(!recent.includes(id('c114')), 'released assignment is not counted');
      assert.ok(!recent.includes(id('c115')), 'started trip with startMileage is not counted');
      assert.ok(!recent.includes(id('c117')), '10 minutes past start stays in the grace window');
      assert.ok(older.includes(id('c116')), 'old IN_PROGRESS missing departure lands in older');
    });

    await test('ferrySummary counts only unresolved ferry odometer issues (recent + older)', () => {
      assert.deepStrictEqual(ferryResult, { count: 2, olderCount: 3 });
    });

    await test('requests odometerIssue recent filter returns the recent Dashboard car trips', () => {
      assert.strictEqual(listedRecent.total, carResult.count);
      assert.strictEqual(listedRecent.items.length, carResult.count);
      const expected = ['c102', 'c107', 'c112', 'c118']
        .map((s) => '00000000-0000-4000-8000-00000000' + s)
        .sort();
      assert.deepStrictEqual(listedRecent.items.map((i: any) => i.id).sort(), expected);
      assert.deepStrictEqual(listedRecentOne.items.map((i: any) => i.id).sort(), expected);
      assert.strictEqual(listedRecentOne.total, carResult.count);
    });

    await test('requests odometerIssue older filter returns the older Dashboard car trips', () => {
      assert.strictEqual(listedOlder.total, carResult.olderCount);
      assert.strictEqual(listedOlder.items.length, carResult.olderCount);
      const expected = ['c101', 'c103', 'c109', 'c116']
        .map((s) => '00000000-0000-4000-8000-00000000' + s)
        .sort();
      assert.deepStrictEqual(listedOlder.items.map((i: any) => i.id).sort(), expected);
    });
  } catch (e: any) {
    failures.push('seed/setup: ' + (e?.message ?? e));
    console.error('  FAIL seed/setup\n    ' + (e?.stack ?? e));
  } finally {
    await cleanup();
    await client.$disconnect().catch(() => {});
    if (ownDb) {
      try {
        const base = dbUrl.slice(0, dbUrl.lastIndexOf('/'));
        const dbName = dbUrl.slice(dbUrl.lastIndexOf('/') + 1).split('?')[0] || `ams_test_${process.pid}`;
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

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
