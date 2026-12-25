/**
 * Plan §17.6 Phase 1B — idempotent backfill of car_trip_legs Leg 1.
 *
 * Runs against a REAL throwaway Postgres (same pattern as announcement-mine-db):
 * applies every migration with `prisma migrate deploy`, seeds fixtures covering
 * every status mapping branch, the shared-trip group, b2b pre-entered end
 * odometer, legacy Ready/startOdo parity variants and Q14 odometer mismatches,
 * then runs dry-run → apply → verification → idempotent re-run and a refused
 * partial-state apply.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase1-leg-backfill.test.ts
 */
const assert = require('assert');
const { execSync } = require('child_process');
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');
const bf = require('../src/scripts/backfill-car-trip-legs');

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
const EXPECTED_TESTS = 17;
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
const U = id(2001);
const V1 = id(2002);
const SG = id(2601);
const E_LINKED = id(2701);
const E_STANDALONE = id(2702);
const A = (n: number) => id(2100 + n);
const R = (n: number) => id(2200 + n);
const CR = (n: number) => id(2300 + n);
const T = (n: number) => id(2500 + n);
const TS = '2026-12-20 01:00:00';

async function main() {
  console.log('\n-- Plan §17.6 Phase 1B backfill --');

  let dbUrl: string | null = null;
  let ownDb = false;
  if (process.env.TEST_PG_URL) {
    ownDb = true;
    dbUrl = withDbName(process.env.TEST_PG_URL, `phase1_backfill_${process.pid}`);
  } else if (process.env.DATABASE_URL) {
    dbUrl = process.env.DATABASE_URL;
  } else {
    const dockerUrl = pgUrlFromDocker();
    if (dockerUrl) {
      ownDb = true;
      dbUrl = withDbName(dockerUrl, `phase1_backfill_${process.pid}`);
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

  const q = (sql: string): Promise<any[]> => client.$queryRawUnsafe(sql);
  const x = (sql: string) => client.$executeRawUnsafe(sql);
  const one = async (sql: string): Promise<any> => (await q(sql))[0];
  const countOf = async (sql: string): Promise<number> => Number((await one(sql)).n);

  const lit = (v: any): string => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  };
  const seed = async (table: string, row: Record<string, any>): Promise<void> => {
    const cols = Object.keys(row).map((k) => `"${k}"`).join(',');
    const vals = Object.values(row).map(lit).join(',');
    await x(`INSERT INTO "${table}" (${cols}) VALUES (${vals})`);
  };

  async function addCar(
    n: number,
    opts: { a?: Record<string, any>; trip?: Record<string, any>; cr?: Record<string, any> } = {},
  ): Promise<void> {
    await seed('request_documents', {
      id: R(n), docNumber: `PHASE1B-${n}`, title: 'Phase 1B backfill', requesterId: U, createdAt: TS, updatedAt: TS,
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
    id: U, username: 'phase1_backfill_user', passwordHash: 'x', fullName: 'Phase One',
    createdAt: TS, updatedAt: TS,
  });
  await seed('vehicles', {
    id: V1, vehicleNo: 'PHASE1-BACKFILL-CAR', brandModel: 'Test Car', createdAt: TS, updatedAt: TS,
  });

  // 1 ASSIGNED
  await addCar(1, {});
  // 2 NOTED
  await addCar(2, { a: { driverNotedAt: '2026-12-20 02:00:00' } });
  // 3 READY via pendingOdoStage
  await addCar(3, { a: { driverNotedAt: '2026-12-20 02:00:00', pendingOdoStage: 'READY' } });
  // 4 READY via pendingOdoStage + driverArrivedAt, no start odometer (parity row)
  await addCar(4, {
    a: { driverNotedAt: '2026-12-20 02:00:00', pendingOdoStage: 'READY', driverArrivedAt: '2026-12-20 03:00:00' },
  });
  // 5 DEPARTED via trip STARTED, no odometer
  await addCar(5, { trip: { status: 'STARTED', startedAt: TS } });
  // 6 DEPARTED via startOdoKm, trip NOT_STARTED
  await addCar(6, {
    a: { startOdoKm: 1000, startOdoAt: '2026-12-20 04:00:00' },
    trip: { status: 'NOT_STARTED', startMileage: 1000 },
  });
  // 7 BACK_AT_OFFICE (full field copy fixture)
  await addCar(7, {
    a: {
      driverNotedAt: '2026-12-20 02:00:00', driverArrivedAt: '2026-12-20 02:30:00',
      driverBackAtOfficeAt: '2026-12-20 05:00:00',
      tripInstruction: 'Take the north gate',
      telegramMessageId: 'tg-777',
      estimatedReturnAt: '2026-12-20 06:00:00',
      requesterDelayUntil: '2026-12-20 05:15:00', requesterDelayMinutes: 15,
      requesterDelayAskedAt: '2026-12-20 04:55:00',
      requesterArrivedAt: '2026-12-20 05:12:00', requesterReadyAt: '2026-12-20 04:45:00',
      requesterEtaCardSentAt: '2026-12-20 04:40:00',
      startOdoKm: 1100, startOdoPhoto: 'start.jpg', startOdoAt: '2026-12-20 04:00:00',
      endOdoKm: 1200, endOdoPhoto: 'end.jpg', endOdoAt: '2026-12-20 04:59:00',
      pendingOdoStage: 'BACK', pendingOdoPhoto: 'p.jpg', pendingOdoFileId: 'file-1',
      pendingOdoKm: 1199, pendingOdoAt: '2026-12-20 04:58:00',
      odoReadKm: 1198, odoReadAt: '2026-12-20 04:58:30', odoReadSource: 'OCR',
      odoReadConfidence: 'HIGH', odoCheckedAt: '2026-12-20 04:58:40',
    },
    trip: { status: 'STARTED', startMileage: 1100, endMileage: 1200, startedAt: TS },
  });
  // 8 RELEASED wins over BACK_AT_OFFICE
  await addCar(8, {
    a: {
      releasedAt: '2026-12-20 06:00:00', driverBackAtOfficeAt: '2026-12-20 05:00:00',
      startOdoKm: 1300, startOdoAt: '2026-12-20 04:30:00',
    },
    trip: { status: 'STARTED', startMileage: 1300 },
  });
  // 9 COMPLETED trip wins over RELEASED/BACK_AT_OFFICE (mirror matches)
  await addCar(9, {
    a: {
      releasedAt: '2026-12-20 07:00:00', driverBackAtOfficeAt: '2026-12-20 06:00:00',
      startOdoKm: 2000, endOdoKm: 2050,
      startOdoAt: '2026-12-20 04:00:00', endOdoAt: '2026-12-20 05:50:00',
    },
    trip: { status: 'COMPLETED', startMileage: 2000, endMileage: 2050, completedAt: TS },
  });
  // 10 CANCELLED trip wins over RELEASED/NOTED
  await addCar(10, {
    a: { releasedAt: '2026-12-20 06:00:00', driverNotedAt: '2026-12-20 02:00:00' },
    trip: { status: 'CANCELLED' },
  });
  // 11 READY via driverArrivedAt with pendingOdoStage=BACK (parity variant)
  await addCar(11, {
    a: {
      driverNotedAt: '2026-12-20 02:00:00', pendingOdoStage: 'BACK',
      driverArrivedAt: '2026-12-20 07:00:00',
    },
  });
  // 12 legacy NULL odometer (trip mileage kept; no reconcile)
  await addCar(12, {
    a: { driverNotedAt: '2026-12-20 02:00:00' },
    trip: { status: 'STARTED', startMileage: 31000 },
  });
  // 13 Q14 odometer mismatch (mirror differs both ways)
  await addCar(13, {
    a: {
      startOdoKm: 4000, endOdoKm: 4100,
      startOdoAt: '2026-12-20 04:00:00', endOdoAt: '2026-12-20 05:00:00',
    },
    trip: { status: 'COMPLETED', startMileage: 3990, endMileage: 4105, completedAt: TS },
  });
  // 14 b2b pre-entered endOdoKm (trip mirror already matches)
  await addCar(14, {
    a: {
      startOdoKm: 5000, endOdoKm: 5555,
      startOdoAt: '2026-12-20 04:00:00', endOdoAt: '2026-12-20 05:00:00',
    },
    trip: { status: 'NOT_STARTED', startMileage: 5000, endMileage: 5555 },
  });
  // 15 pendingOdoStage=READY with startOdoKm -> DEPARTED (parity row)
  await addCar(15, {
    a: { pendingOdoStage: 'READY', startOdoKm: 1500, startOdoAt: '2026-12-20 04:00:00' },
  });
  // 16/17 shared-trip group (same sharedTripId, both active)
  await addCar(16, { cr: { sharedTripId: SG }, a: { driverNotedAt: '2026-12-20 02:00:00' } });
  await addCar(17, {
    cr: { sharedTripId: SG },
    a: { driverNotedAt: '2026-12-20 02:00:00', pendingOdoStage: 'READY' },
  });

  await seed('car_expenses', {
    id: E_LINKED, tripId: T(9), vehicleId: V1, type: 'FUEL', amount: 12.5,
    createdById: U, createdAt: TS,
  });
  await seed('car_expenses', {
    id: E_STANDALONE, tripId: null, vehicleId: V1, type: 'FUEL', amount: 20,
    createdById: U, createdAt: TS,
  });

  // ---------------------------------------------------------------- tests
  let dry1: any;
  await test('preflight dry-run reports baseline counts with zero errors and no writes', async () => {
    dry1 = await bf.runDryRun(client);
    assert.strictEqual(dry1.ok, true);
    assert.deepStrictEqual(dry1.preflight.errors, []);
    assert.deepStrictEqual(dry1.preflight.baseline, {
      assignments: 17, trips: 9, car_requests: 17, trip_expenses: 1,
      standalone_fuel: 1, existing_legs: 0, assignmentsWithoutSeq1Leg: 17,
    });
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`), 0);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "trip_change_logs"`), 0);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_assignments" WHERE "activeLegId" IS NOT NULL`), 0);
  });

  await test('dry-run status mapping matches every fixture branch', async () => {
    assert.deepStrictEqual(dry1.statusMapping, {
      ASSIGNED: 1, NOTED: 2, READY: 4, DEPARTED: 5,
      BACK_AT_OFFICE: 1, COMPLETED: 2, RELEASED: 1, CANCELLED: 1,
    });
  });

  await test('dry-run reports legacy Ready/startOdo parity counters', async () => {
    assert.deepStrictEqual(dry1.parity, {
      ready_with_start_km: 1, ready_without_start_km: 3,
      ready_with_start_at: 1, arrived_without_start_km: 2,
    });
  });

  await test('dry-run preview lists only the Q14 odometer mismatch rows', async () => {
    assert.strictEqual(dry1.odometerMismatchPreview.length, 1);
    const m = dry1.odometerMismatchPreview[0];
    assert.strictEqual(m.assignmentId, A(13));
    assert.strictEqual(m.tripId, T(13));
    assert.strictEqual(m.startMileage, 3990);
    assert.strictEqual(m.startOdoKm, 4000);
    assert.strictEqual(m.endMileage, 4105);
    assert.strictEqual(m.endOdoKm, 4100);
  });

  await test('dry-run planned counts match fixtures', async () => {
    assert.deepStrictEqual(dry1.planned, {
      legsToInsert: 17, pointersToSet: 17, tripsToLink: 9,
      expensesToLink: 1, odoReconcileRows: 1,
    });
  });

  let applied: any;
  await test('apply inserts 17 legs and links pointers/trips/expenses with 1 reconcile', async () => {
    applied = await bf.runApply(client);
    assert.strictEqual(applied.ok, true);
    assert.strictEqual(applied.refused, false);
    assert.deepStrictEqual(applied.applied, {
      legsInserted: 17, pointersSet: 17, tripsLinked: 9,
      expensesLinked: 1, reconcileLogs: 1, odoMirrored: 1,
    });
  });

  await test('every assignment has one seq=1 leg and its activeLegId points at it', async () => {
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`), 17);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE seq = 1`), 17);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_assignments" WHERE "activeLegId" IS NULL`), 0);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_assignments" a
         JOIN "car_trip_legs" l ON l.id = a."activeLegId"
       WHERE l."assignmentId" <> a.id OR l."requestId" <> a."requestId" OR l.seq <> 1`), 0);
  });

  await test('leg status mapping and terminal precedence are correct per assignment', async () => {
    const rows = await q(
      `SELECT l."assignmentId", l.status FROM "car_trip_legs" l ORDER BY l."assignmentId"`);
    const got: Record<string, string> = {};
    for (const r of rows) got[r.assignmentId] = r.status;
    const expected: Record<number, string> = {
      1: 'ASSIGNED', 2: 'NOTED', 3: 'READY', 4: 'READY', 5: 'DEPARTED',
      6: 'DEPARTED', 7: 'BACK_AT_OFFICE', 8: 'RELEASED', 9: 'COMPLETED',
      10: 'CANCELLED', 11: 'READY', 12: 'DEPARTED', 13: 'COMPLETED',
      14: 'DEPARTED', 15: 'DEPARTED', 16: 'NOTED', 17: 'READY',
    };
    for (let n = 1; n <= 17; n++) {
      assert.strictEqual(got[A(n)], expected[n], `assignment ${n} status`);
    }
  });

  await test('leg copies assignment fields, links and timestamps', async () => {
    const a = await one(`SELECT * FROM "car_assignments" WHERE id = '${A(7)}'`);
    const l = await one(`SELECT * FROM "car_trip_legs" WHERE "assignmentId" = '${A(7)}'`);
    const fields = [
      'requestId', 'carRequestId', 'vehicleId', 'driverId', 'assignedById', 'assignedAt',
      'tripInstruction', 'releasedAt', 'driverNotedAt', 'driverArrivedAt', 'driverBackAtOfficeAt',
      'estimatedReturnAt', 'requesterDelayUntil', 'requesterDelayMinutes', 'requesterDelayAskedAt',
      'requesterArrivedAt', 'requesterReadyAt', 'requesterEtaCardSentAt',
      'startOdoKm', 'startOdoPhoto', 'startOdoAt', 'endOdoKm', 'endOdoPhoto', 'endOdoAt',
      'pendingOdoStage', 'pendingOdoPhoto', 'pendingOdoFileId', 'pendingOdoKm', 'pendingOdoAt',
      'odoReadKm', 'odoReadAt', 'odoReadSource', 'odoReadConfidence', 'odoCheckedAt',
      'telegramMessageId',
    ];
    for (const f of fields) {
      assert.deepStrictEqual(l[f], a[f], 'field ' + f);
    }
    assert.strictEqual(l.tripInstruction, 'Take the north gate');
    assert.strictEqual(l.telegramMessageId, 'tg-777');
    assert.strictEqual(l.requesterDelayMinutes, 15);
    assert.strictEqual(l.odoReadSource, 'OCR');
    assert.strictEqual(l.assignedAt.getTime(), a.assignedAt.getTime());
  });

  await test('trips and trip expenses are linked; standalone fuel stays NULL', async () => {
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trips" t
         JOIN "car_assignments" a ON a.id = t."assignmentId"
       WHERE t."legId" IS DISTINCT FROM a."activeLegId"`), 0);
    const e = await one(`SELECT "legId", "tripId" FROM "car_expenses" WHERE id = '${E_LINKED}'`);
    const t = await one(`SELECT "legId" FROM "car_trips" WHERE id = '${T(9)}'`);
    assert.ok(t.legId);
    assert.strictEqual(e.legId, t.legId);
    const s = await one(`SELECT "legId", "tripId" FROM "car_expenses" WHERE id = '${E_STANDALONE}'`);
    assert.strictEqual(s.tripId, null);
    assert.strictEqual(s.legId, null);
  });

  await test('shared-trip group requests each get their own active leg', async () => {
    const crs = await q(
      `SELECT "sharedTripId" FROM "car_requests" WHERE id IN ('${CR(16)}','${CR(17)}')`);
    assert.strictEqual(crs.length, 2);
    assert.ok(crs[0].sharedTripId);
    assert.strictEqual(crs[0].sharedTripId, crs[1].sharedTripId);
    const legs = await q(
      `SELECT id, "assignmentId", status FROM "car_trip_legs"
       WHERE "assignmentId" IN ('${A(16)}','${A(17)}') ORDER BY "assignmentId"`);
    assert.strictEqual(legs.length, 2);
    assert.notStrictEqual(legs[0].id, legs[1].id);
    assert.strictEqual(legs[0].assignmentId, A(16));
    assert.strictEqual(legs[0].status, 'NOTED');
    assert.strictEqual(legs[1].assignmentId, A(17));
    assert.strictEqual(legs[1].status, 'READY');
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_assignments"
       WHERE id IN ('${A(16)}','${A(17)}') AND "activeLegId" IS NOT NULL`), 2);
  });

  await test('b2b pre-entered endOdoKm is copied to the leg with mirror parity', async () => {
    const l = await one(
      `SELECT "startOdoKm", "endOdoKm" FROM "car_trip_legs" WHERE "assignmentId" = '${A(14)}'`);
    assert.strictEqual(l.startOdoKm, 5000);
    assert.strictEqual(l.endOdoKm, 5555);
    const t = await one(`SELECT "startMileage", "endMileage" FROM "car_trips" WHERE id = '${T(14)}'`);
    assert.strictEqual(t.startMileage, 5000);
    assert.strictEqual(t.endMileage, 5555);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(14)}'`), 0);
  });

  await test('Q14 odometer mismatch reconciles to leg values and writes one audit log', async () => {
    const t = await one(
      `SELECT "startMileage", "endMileage", "legId" FROM "car_trips" WHERE id = '${T(13)}'`);
    const a = await one(`SELECT "activeLegId", "requestId" FROM "car_assignments" WHERE id = '${A(13)}'`);
    assert.strictEqual(t.startMileage, 4000);
    assert.strictEqual(t.endMileage, 4100);
    assert.strictEqual(t.legId, a.activeLegId);
    const logs = await q(
      `SELECT * FROM "trip_change_logs" WHERE "changeType" = 'BACKFILL_RECONCILE_ODO'`);
    assert.strictEqual(logs.length, 1);
    const log = logs[0];
    assert.strictEqual(log.requestId, a.requestId);
    assert.strictEqual(log.assignmentId, A(13));
    assert.strictEqual(log.legId, a.activeLegId);
    assert.strictEqual(log.actorName, 'BACKFILL');
    assert.strictEqual(log.reason, 'Q14: leg odometer wins over trip mirror');
    assert.deepStrictEqual(log.before, { tripId: T(13), startMileage: 3990, endMileage: 4105 });
    assert.deepStrictEqual(log.after, { startMileage: 4000, endMileage: 4100 });
  });

  await test('legacy NULL odometer stays NULL, is not reconciled and is reported', async () => {
    const l = await one(
      `SELECT "startOdoKm", "endOdoKm" FROM "car_trip_legs" WHERE "assignmentId" = '${A(12)}'`);
    assert.strictEqual(l.startOdoKm, null);
    assert.strictEqual(l.endOdoKm, null);
    const t = await one(`SELECT "startMileage", "endMileage" FROM "car_trips" WHERE id = '${T(12)}'`);
    assert.strictEqual(t.startMileage, 31000);
    assert.strictEqual(t.endMileage, null);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "assignmentId" = '${A(12)}'`), 0);
    const v = await bf.runVerification(client);
    assert.strictEqual(v.legsMissingStart, 10);
    assert.strictEqual(v.legsMissingEnd, 13);
    assert.strictEqual(v.odoMismatch, 0);
  });

  await test('verification passes with zero contract violations', async () => {
    const v = await bf.runVerification(client);
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.counts, { legs: 17, assignments: 17 });
    assert.deepStrictEqual(v.seqAnomalies, []);
    assert.strictEqual(v.missingPointer, 0);
    assert.strictEqual(v.badPointer, 0);
    assert.strictEqual(v.activeContractViolations, 0);
    assert.strictEqual(v.tripsMissingLeg, 0);
    assert.strictEqual(v.tripExpenseMissingLeg, 0);
    assert.strictEqual(v.standaloneWithLeg, 0);
    assert.strictEqual(v.odoMismatch, 0);
    assert.strictEqual(v.backfillLogs, 1);
    assert.strictEqual(v.violationTotal, 0);
  });

  const tableChecksum = async (): Promise<Record<string, string>> => {
    const tables = ['car_trip_legs', 'trip_change_logs', 'car_assignments', 'car_trips', 'car_expenses'];
    const out: Record<string, string> = {};
    for (const t of tables) {
      const r = await one(
        `SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x.id), '')) AS h, count(*)::int AS n
         FROM "${t}" x`);
      out[t] = `${r.h}:${r.n}`;
    }
    return out;
  };

  await test('second apply is idempotent (0 changes) and table checksums stay identical', async () => {
    const before = await tableChecksum();
    const again = await bf.runApply(client);
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.refused, false);
    assert.deepStrictEqual(again.applied, {
      legsInserted: 0, pointersSet: 0, tripsLinked: 0,
      expensesLinked: 0, reconcileLogs: 0, odoMirrored: 0,
    });
    const after = await tableChecksum();
    assert.deepStrictEqual(after, before);
    const dry2 = await bf.runDryRun(client);
    assert.strictEqual(dry2.ok, true);
    assert.deepStrictEqual(dry2.planned, {
      legsToInsert: 0, pointersToSet: 0, tripsToLink: 0,
      expensesToLink: 0, odoReconcileRows: 0,
    });
    assert.strictEqual(dry2.odometerMismatchPreview.length, 0);
  });

  await test('preflight refuses a partial backfill state and apply writes nothing', async () => {
    await addCar(18, {});
    const dry = await bf.runDryRun(client);
    assert.strictEqual(dry.ok, false);
    assert.ok(dry.preflight.errors.includes('partial_backfill_state'));
    const refused = await bf.runApply(client);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.refused, true);
    assert.deepStrictEqual(refused.applied, {
      legsInserted: 0, pointersSet: 0, tripsLinked: 0,
      expensesLinked: 0, reconcileLogs: 0, odoMirrored: 0,
    });
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`), 17);
    assert.strictEqual(await countOf(
      `SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId" = '${A(18)}'`), 0);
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
      await c2.$executeRawUnsafe(`DELETE FROM "request_documents" WHERE "docNumber" LIKE 'PHASE1B-%'`);
      await c2.$executeRawUnsafe(`DELETE FROM "vehicles" WHERE id = '${V1}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "users" WHERE id = '${U}'`);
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
