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
const { CarsService } = require('../src/cars/cars.service');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { AuditService } = require('../src/audit/audit.service');
const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, withTelegramConfig } = require('./telegram-harness');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const EXPECTED_TESTS = 16;

const U = '00000000-0000-4000-8000-00000000c001';
const V = '00000000-0000-4000-8000-00000000c002';
const D = '00000000-0000-4000-8000-00000000c003';
const V2 = '00000000-0000-4000-8000-00000000c004';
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
    await del(() => client.auditLog.deleteMany({ where: { recordId: { in: docs } } }));
    await del(() => client.carAssignment.deleteMany({ where: { id: { in: assignments } } }));
    await del(() => client.ferryTrip.deleteMany({ where: { id: { in: ferryIds } } }));
    await del(() => client.requestDocument.deleteMany({ where: { id: { in: docs } } }));
    await del(() => client.user.deleteMany({ where: { id: U } }));
    await del(() => client.driver.deleteMany({ where: { id: D } }));
    await del(() => client.vehicle.deleteMany({ where: { id: { in: [V, V2] } } }));
  };

  const svc: any = new OdometerIssuesService(client, { log: async () => undefined } as any);
  try {
    // Remove any leftovers from an interrupted shared-DB run.
    await cleanup();

    await client.$executeRawUnsafe(
      `INSERT INTO users (id, username, "passwordHash", "fullName", "updatedAt")
       VALUES ('${U}', 'odo-test-user', 'x', 'Odo Test', now())`,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO vehicles (id, "vehicleNo", "brandModel", "updatedAt")
       VALUES ('${V}', 'ODO-TEST-1', 'Test', now()), ('${V2}', 'ODO-TEST-2', 'Test', now())`,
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

    // COMPLETED web trip: the readings live on car_trips.startMileage/endMileage,
    // so it must not count as a missing odometer even when car_assignments is null.
    await doc('00000000-0000-4000-8000-00000000c119', 'COMPLETED', 3);
    await assign('00000000-0000-4000-8000-00000000c219', '00000000-0000-4000-8000-00000000c119', { assignedDaysAgo: 3 });
    await trip('00000000-0000-4000-8000-00000000c619', '00000000-0000-4000-8000-00000000c219', 'STARTED', 1000);
    await client.carTrip.update({ where: { id: '00000000-0000-4000-8000-00000000c619' }, data: { status: 'COMPLETED', endMileage: 1050 } });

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

    await test('COMPLETED trips with car_trips mileage are not flagged as missing readings', () => {
      const recent = listedRecent.items.map((i: any) => i.id);
      assert.ok(!recent.includes('00000000-0000-4000-8000-00000000c119'), 'car_trips readings count as recorded');
      assert.ok(recent.includes('00000000-0000-4000-8000-00000000c102'), 'a COMPLETED trip missing its end reading still counts');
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

    // ------------------------------------------------ clear pending READY capture
    const actor = { userId: U, username: 'odo-test' };
    const idOf = (s: string) => '00000000-0000-4000-8000-00000000' + s;
    const auditSvc: any = new AuditService(client);
    // The TelegramService wire only needs a fake row for arming via the public
    // vehicle-confirm callback; clearPendingOdometer does the real DB write.
    const tgRows: Record<string, any> = {};
    const tgPrisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      carAssignment: {
        findUnique: async (args: any) => {
          const row = tgRows[args?.where?.id];
          if (!row) return null;
          if (args?.select?.pendingOdoPhoto && Object.keys(args.select).length === 1) return { pendingOdoPhoto: row.pendingOdoPhoto ?? null };
          return row;
        },
        update: async (args: any) => {
          const row = tgRows[args?.where?.id];
          if (row) Object.assign(row, args.data);
          return row;
        },
      },
    };
    withTelegramConfig(tgPrisma);
    const tg: any = new TelegramService(tgPrisma, {} as any, {} as any, { publish: () => undefined } as any);
    bindTelegramApi(tg, []);
    tg.sendAssignment = async () => undefined;
    tg.notifyDriverOfReassign = async () => undefined;
    const clearSvc: any = new CarsService(
      client,
      {} as any,
      {} as any,
      { notify: async () => undefined } as any,
      auditSvc,
      tg,
      {} as any,
      { publish: () => undefined } as any,
    );
    const codeOf = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return null;
      } catch (e: any) {
        const res = e?.getResponse?.();
        return {
          status: e?.getStatus?.(),
          code: res && typeof res === 'object' ? res.code : undefined,
          message: typeof res === 'string' ? res : (res?.message ?? e?.message),
        };
      }
    };
    const countClearedAudit = async (docId: string) =>
      client.auditLog.count({ where: { action: 'CAR_ODOMETER_PENDING_CLEARED', recordId: docId } });

    await test('clearPendingOdometer clears a READY capture, audits it and clears memory + photo', async () => {
      const docId = idOf('c120');
      const asgId = idOf('c220');
      const photoName = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd.jpg';
      await doc(docId, 'IN_PROGRESS', 0);
      await assign(asgId, docId, { pending: 'READY' });
      const pendingAt = new Date('2026-12-22T10:00:00.000Z');
      await client.carAssignment.update({
        where: { id: asgId },
        data: { pendingOdoPhoto: photoName, pendingOdoFileId: 'file-clear-1', pendingOdoKm: 341250, pendingOdoAt: pendingAt },
      });
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-clear-'));
      const prevUpload = process.env.UPLOAD_PATH;
      process.env.UPLOAD_PATH = tmpRoot;
      const pendDir = path.join(tmpRoot, 'odometer', 'pending');
      fs.mkdirSync(pendDir, { recursive: true });
      fs.writeFileSync(path.join(pendDir, photoName), 'pending-photo');
      tgRows[asgId] = {
        id: asgId, startOdoKm: null, endOdoKm: null,
        driver: { name: 'Odo Test Driver', telegramChatId: 'chat-clear' },
        vehicle: { brandModel: 'Test', vehicleNo: 'ODO-TEST-1' },
        carRequest: { pickupLocation: 'Office', destination: 'Odo test' },
        request: { docNumber: 'CAR-ODO-CLEAR', requesterId: U, requester: { telegramChatId: null } },
      };
      await dispatchUpdate(tg, callbackUpdate('chat-clear', `vehconfirm:yes:${asgId}:READY`, 'cb-arm'));
      await flush(20);
      await client.carAssignment.update({ where: { id: asgId }, data: { pendingOdoAt: pendingAt } });
      try {
        const res = await clearSvc.clearPendingOdometer(docId, '  Car did not leave  ', actor);
        assert.deepStrictEqual(res, { id: asgId, cleared: true });
        const row = await client.carAssignment.findUnique({ where: { id: asgId } });
        assert.strictEqual(row.pendingOdoStage, null);
        assert.strictEqual(row.pendingOdoPhoto, null);
        assert.strictEqual(row.pendingOdoFileId, null);
        assert.strictEqual(row.pendingOdoKm, null);
        assert.strictEqual(row.pendingOdoAt, null);
        const auditRow = await client.auditLog.findFirst({ where: { action: 'CAR_ODOMETER_PENDING_CLEARED', recordId: docId } });
        assert.ok(auditRow, 'audit row is written');
        assert.strictEqual(auditRow.module, 'CARS');
        assert.strictEqual(auditRow.userId, U);
        assert.strictEqual(auditRow.username, 'odo-test');
        assert.strictEqual(auditRow.newValue.stage, 'READY');
        assert.strictEqual(auditRow.newValue.pendingOdoKm, 341250);
        assert.strictEqual(auditRow.newValue.hasPhoto, true);
        assert.strictEqual(auditRow.newValue.comment, 'Car did not leave');
        assert.ok(String(auditRow.newValue.pendingOdoAt).startsWith('2026-12-22'));
        assert.strictEqual(tg.pendingOdoState('chat-clear'), undefined, 'in-memory capture is cleared');
        assert.strictEqual(fs.existsSync(path.join(pendDir, photoName)), false, 'pending photo file is deleted');
      } finally {
        if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    const docRef = idOf('c123');
    const asgRef = idOf('c223');
    await doc(docRef, 'IN_PROGRESS', 0);
    await assign(asgRef, docRef, { pending: 'READY' });
    const resetRefusal = async (over: Record<string, unknown> = {}) => {
      await client.carTrip.deleteMany({ where: { assignmentId: asgRef } });
      await client.requestDocument.update({ where: { id: docRef }, data: { status: 'IN_PROGRESS' } });
      await client.carAssignment.update({
        where: { id: asgRef },
        data: {
          releasedAt: null,
          pendingOdoStage: 'READY',
          pendingOdoPhoto: null,
          pendingOdoFileId: null,
          pendingOdoKm: 500,
          pendingOdoAt: new Date('2026-12-22T10:00:00Z'),
          startOdoKm: null,
          startOdoAt: null,
          startOdoPhoto: null,
          driverArrivedAt: null,
          endOdoKm: null,
          endOdoAt: null,
          driverBackAtOfficeAt: null,
          ...over,
        },
      });
    };

    await test('clearPendingOdometer refuses BACK, existing readings/stamps with stable codes', async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ pendingOdoStage: 'BACK' }, 'ODO_PENDING_NOT_READY'],
        [{ startOdoKm: 100 }, 'ODO_READING_ALREADY_EXISTS'],
        [{ startOdoAt: new Date('2026-12-22T10:01:00Z') }, 'ODO_READING_ALREADY_EXISTS'],
        [{ startOdoPhoto: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg' }, 'ODO_READING_ALREADY_EXISTS'],
        [{ endOdoKm: 200 }, 'ODO_READING_ALREADY_EXISTS'],
        [{ endOdoAt: new Date('2026-12-22T10:02:00Z') }, 'ODO_READING_ALREADY_EXISTS'],
        [{ driverArrivedAt: new Date('2026-12-22T10:03:00Z') }, 'ODO_READING_ALREADY_EXISTS'],
        [{ driverBackAtOfficeAt: new Date('2026-12-22T10:04:00Z') }, 'ODO_READING_ALREADY_EXISTS'],
      ];
      for (const [over, code] of cases) {
        await resetRefusal(over);
        const got = await codeOf(() => clearSvc.clearPendingOdometer(docRef, 'valid note', actor));
        assert.ok(got, `expected refusal for ${Object.keys(over)[0]}`);
        assert.strictEqual(got.status, 409, `${Object.keys(over)[0]} status`);
        assert.strictEqual(got.code, code, `${Object.keys(over)[0]} code`);
        const row = await client.carAssignment.findUnique({ where: { id: asgRef } });
        assert.strictEqual(row.pendingOdoStage, over.pendingOdoStage ?? 'READY', 'pending stage kept on refusal');
      }
      assert.strictEqual(await countClearedAudit(docRef), 0, 'no audit row on refusal');
    });

    await test('clearPendingOdometer refuses non-live assignment / not IN_PROGRESS', async () => {
      await resetRefusal({ releasedAt: new Date('2026-12-22T10:05:00Z') });
      let got = await codeOf(() => clearSvc.clearPendingOdometer(docRef, 'valid note', actor));
      assert.strictEqual(got.status, 404);
      assert.strictEqual(got.code, 'ODO_PENDING_NOT_FOUND');
      await resetRefusal();
      await client.requestDocument.update({ where: { id: docRef }, data: { status: 'COMPLETED' } });
      got = await codeOf(() => clearSvc.clearPendingOdometer(docRef, 'valid note', actor));
      assert.strictEqual(got.status, 404);
      assert.strictEqual(got.code, 'ODO_PENDING_NOT_FOUND');
      const row = await client.carAssignment.findUnique({ where: { id: asgRef } });
      assert.strictEqual(row.pendingOdoStage, 'READY');
      assert.strictEqual(await countClearedAudit(docRef), 0);
    });

    await test('clearPendingOdometer refuses any car_trips row (NOT_STARTED and STARTED)', async () => {
      await resetRefusal();
      const tripId = idOf('c623');
      await client.carTrip.create({ data: { id: tripId, assignmentId: asgRef, status: 'NOT_STARTED' } });
      let got = await codeOf(() => clearSvc.clearPendingOdometer(docRef, 'valid note', actor));
      assert.strictEqual(got.status, 409);
      assert.strictEqual(got.code, 'ODO_TRIP_ALREADY_STARTED');
      await client.carTrip.update({ where: { id: tripId }, data: { status: 'STARTED' } });
      got = await codeOf(() => clearSvc.clearPendingOdometer(docRef, 'valid note', actor));
      assert.strictEqual(got.status, 409);
      assert.strictEqual(got.code, 'ODO_TRIP_ALREADY_STARTED');
      const row = await client.carAssignment.findUnique({ where: { id: asgRef } });
      assert.strictEqual(row.pendingOdoStage, 'READY');
      assert.strictEqual(await countClearedAudit(docRef), 0);
      await client.carTrip.deleteMany({ where: { assignmentId: asgRef } });
    });

    await test('reassign still refuses a pending READY capture and keeps it', async () => {
      const docId = idOf('c122');
      const asgId = idOf('c222');
      await doc(docId, 'IN_PROGRESS', 0);
      await carRequestRow(idOf('c522'), docId, "now() - interval '1 hour'", "now() + interval '2 hours'");
      await client.carRequest.update({ where: { requestId: docId }, data: { vehicleId: V } });
      await assign(asgId, docId, { pending: 'READY' });
      await client.carAssignment.update({ where: { id: asgId }, data: { carRequestId: idOf('c522'), pendingOdoPhoto: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jpg', pendingOdoKm: 600 } });
      const got = await codeOf(() => clearSvc.reassign(docId, { vehicleId: V2, reason: 'Vehicle replacement' }, actor));
      assert.ok(got, 'reassign must refuse while READY pending');
      assert.ok(String(got.message).includes('return km'), 'reassign names the return-km close');
      const row = await client.carAssignment.findUnique({ where: { id: asgId } });
      assert.strictEqual(row.pendingOdoStage, 'READY', 'pending capture is kept');
      assert.strictEqual(row.pendingOdoPhoto, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jpg');
      assert.strictEqual(row.startOdoKm, null);
    });

    await test('reassign succeeds right after clearPendingOdometer clears READY', async () => {
      const docId = idOf('c121');
      const asgId = idOf('c221');
      await doc(docId, 'IN_PROGRESS', 0);
      await carRequestRow(idOf('c521'), docId, "now() - interval '1 hour'", "now() + interval '2 hours'");
      await client.carRequest.update({ where: { requestId: docId }, data: { vehicleId: V } });
      await assign(asgId, docId, { pending: 'READY' });
      await client.carAssignment.update({ where: { id: asgId }, data: { carRequestId: idOf('c521') } });
      const cleared = await clearSvc.clearPendingOdometer(docId, 'Car did not leave', actor);
      assert.strictEqual(cleared.cleared, true);
      const updated = await clearSvc.reassign(docId, { vehicleId: V2, reason: 'Vehicle replacement' }, actor);
      assert.strictEqual(updated.vehicleId, V2, 'reassign moved to the new vehicle');
      const row = await client.carAssignment.findUnique({ where: { id: asgId } });
      assert.strictEqual(row.vehicleId, V2);
      assert.strictEqual(row.pendingOdoStage, null);
      assert.strictEqual(row.startOdoKm, null);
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
