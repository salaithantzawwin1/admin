/**
 * Plan §23 Phase A — RETURNING leg status, changeFromLegId schema, open-leg helpers.
 *
 * Unit part (always runs): leg-model status split + overdue.util open-leg helpers
 * (query shape, exclusions, minimal doubles, fail-closed on lookup error).
 *
 * Real-DB part (throwaway Postgres, same pattern as phase1-leg-schema): applies
 * every migration with `prisma migrate deploy`, then checks the new column/FK/
 * index, the widened status check (RETURNING accepted, unknown rejected), the
 * unchanged one-active-leg-per-request partial unique index (one active +
 * one RETURNING allowed; two active rejected), ON DELETE SET NULL on
 * changeFromLegId, and idempotent re-apply of the migration SQL.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase8-returning-leg.test.ts
 */
const assert = require('assert');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

const {
  openReturnLegWhere, isOpenReturnLeg,
  vehicleHasOpenReturnLeg, driverHasOpenReturnLeg, requestHasOpenReturnLeg, requestReturningLegState,
  openReturnLegVehicleIds, openReturnLegDriverIds, openReturnLegs,
} = require('../src/cars/overdue.util');
const {
  ACTIVE_LEG_STATUSES, RETURNING_LEG_STATUS,
  isActiveLegStatus, isReturningLegStatus, deriveLegOdoStatus,
} = require('../src/cars/leg-model');

const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';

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

/** Split a migration file into single SQL statements (handles $$ blocks). */
function splitSql(sql: string): string[] {
  const stmts: string[] = [];
  let cur = '';
  let i = 0;
  let inSingle = false;
  let dollar: string | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (!inSingle && !dollar && ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      if (nl === -1) break;
      cur += '\n';
      i = nl + 1;
      continue;
    }
    if (!dollar && ch === "'") inSingle = !inSingle;
    if (!inSingle && ch === '$') {
      const m = sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        if (!dollar) dollar = m[0];
        else if (dollar === m[0]) dollar = null;
        cur += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (!inSingle && !dollar && ch === ';') {
      if (cur.trim()) stmts.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

const MIGRATION_FILE = path.resolve(
  __dirname,
  '../prisma/migrations/20261227160000_phase8_swap_returning_leg/migration.sql',
);
const MIGRATION_SQL = fs.readFileSync(MIGRATION_FILE, 'utf8');

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const U = id(2001);
const V1 = id(2002);
const R1 = id(2101);
const R2 = id(2102);
const CR1 = id(2201);
const CR2 = id(2202);
const A1 = id(2301);
const A2 = id(2302);
const L1 = id(2401);
const L2 = id(2402);
const L4 = id(2404);
const L5 = id(2405);

function legSql(legId: string, requestId: string, assignmentId: string, seq: number, status: string): string {
  return `INSERT INTO "car_trip_legs" ("id","requestId","assignmentId","seq","status","vehicleId","assignedById") ` +
    `VALUES ('${legId}','${requestId}','${assignmentId}',${seq},'${status}','${V1}','${U}')`;
}

async function main() {
  console.log('\n-- Plan §23 Phase A: RETURNING leg + changeFromLegId + open-leg helpers --');

  // ------------------------------------------------------------ 1) unit: leg model
  await test('LegStatus adds RETURNING outside ACTIVE and TERMINAL', () => {
    assert.strictEqual(RETURNING_LEG_STATUS, 'RETURNING');
    assert.ok(ACTIVE_LEG_STATUSES.indexOf('RETURNING') === -1, 'RETURNING must not be an active status');
    assert.strictEqual(isReturningLegStatus('RETURNING'), true);
    assert.strictEqual(isReturningLegStatus('DEPARTED'), false);
    assert.strictEqual(isActiveLegStatus('RETURNING'), false);
    assert.strictEqual(isActiveLegStatus('DEPARTED'), true);
  });

  await test('deriveLegOdoStatus keeps a returning leg odometer ACTIVE', () => {
    const leg = { departedAt: new Date(), driverBackAtOfficeAt: null, endOdoKm: null };
    assert.strictEqual(deriveLegOdoStatus(leg, 'RETURNING'), 'ACTIVE');
    assert.strictEqual(deriveLegOdoStatus(leg, 'RELEASED'), 'ACTIVE');
  });

  // ------------------------------------------------------------ 2) unit: open-leg helpers
  await test('openReturnLegWhere pins status RETURNING + no Back at Office', () => {
    assert.deepStrictEqual(openReturnLegWhere, { status: 'RETURNING', driverBackAtOfficeAt: null });
  });

  await test('isOpenReturnLeg reads a loaded leg row', () => {
    assert.strictEqual(isOpenReturnLeg({ status: 'RETURNING', driverBackAtOfficeAt: null }), true);
    assert.strictEqual(isOpenReturnLeg({ status: 'RETURNING', driverBackAtOfficeAt: new Date() }), false);
    assert.strictEqual(isOpenReturnLeg({ status: 'DEPARTED', driverBackAtOfficeAt: null }), false);
    assert.strictEqual(isOpenReturnLeg(null), false);
  });

  await test('vehicleHasOpenReturnLeg queries RETURNING leg for the vehicle', async () => {
    let seen: any = null;
    const db = { carTripLeg: { findFirst: async (args: any) => { seen = args; return { id: 'l1', status: 'RETURNING', driverBackAtOfficeAt: null }; } } };
    assert.strictEqual(await vehicleHasOpenReturnLeg(db, 'v1'), true);
    assert.deepStrictEqual(seen, {
      where: { vehicleId: 'v1', status: 'RETURNING', driverBackAtOfficeAt: null },
      select: { id: true, status: true, driverBackAtOfficeAt: true },
    });
    const empty = { carTripLeg: { findFirst: async () => null } };
    assert.strictEqual(await vehicleHasOpenReturnLeg(empty, 'v1'), false);
  });

  await test('driverHasOpenReturnLeg queries RETURNING leg for the driver and supports exclusions', async () => {
    let seen: any = null;
    const db = { carTripLeg: { findFirst: async (args: any) => { seen = args; return { id: 'l2', status: 'RETURNING', driverBackAtOfficeAt: null }; } } };
    assert.strictEqual(await driverHasOpenReturnLeg(db, 'd1', { excludeRequestId: 'r9', excludeLegId: 'l9' }), true);
    assert.deepStrictEqual(seen, {
      where: {
        driverId: 'd1', requestId: { not: 'r9' }, id: { not: 'l9' },
        status: 'RETURNING', driverBackAtOfficeAt: null,
      },
      select: { id: true, status: true, driverBackAtOfficeAt: true },
    });
    const empty = { carTripLeg: { findFirst: async () => null } };
    assert.strictEqual(await driverHasOpenReturnLeg(empty, 'd1'), false);
  });

  await test('requestHasOpenReturnLeg queries RETURNING leg for the request', async () => {
    let seen: any = null;
    const db = { carTripLeg: { findFirst: async (args: any) => { seen = args; return { id: 'l3', status: 'RETURNING', driverBackAtOfficeAt: null }; } } };
    assert.strictEqual(await requestHasOpenReturnLeg(db, 'r1', { excludeLegId: 'l1' }), true);
    assert.deepStrictEqual(seen, {
      where: { requestId: 'r1', id: { not: 'l1' }, status: 'RETURNING', driverBackAtOfficeAt: null },
      select: { id: true, status: true, driverBackAtOfficeAt: true },
    });
    const empty = { carTripLeg: { findFirst: async () => null } };
    assert.strictEqual(await requestHasOpenReturnLeg(empty, 'r1'), false);
  });

  await test('bulk open-leg helpers return only RETURNING legs and ignore wrong rows', async () => {
    const rows = [
      { id: 'l1', vehicleId: 'v1', driverId: 'd1', status: 'RETURNING', driverBackAtOfficeAt: null },
      { id: 'l2', vehicleId: 'v2', driverId: 'd2', status: 'RETURNING', driverBackAtOfficeAt: null },
      { id: 'l3', vehicleId: 'v3', driverId: 'd3', status: 'COMPLETED', driverBackAtOfficeAt: new Date() },
      { id: 'l4', vehicleId: 'v1', driverId: 'd4', status: 'RETURNING', driverBackAtOfficeAt: new Date() },
    ];
    const db = {
      carTripLeg: {
        findMany: async (args: any) => {
          if (args?.orderBy) assert.deepStrictEqual(args.where, { ...openReturnLegWhere });
          return rows;
        },
      },
    };
    assert.deepStrictEqual((await openReturnLegVehicleIds(db)).sort(), ['v1', 'v2']);
    assert.deepStrictEqual((await openReturnLegDriverIds(db)).sort(), ['d1', 'd2']);
    const list = await openReturnLegs(db, {}, { requestId: true });
    assert.deepStrictEqual(list.map((l: any) => l.id), ['l1', 'l2']);
    assert.deepStrictEqual(await openReturnLegs({}, {}), []);
    assert.deepStrictEqual(await openReturnLegVehicleIds({}), []);
  });

  await test('open-leg helpers are safe on minimal/incomplete inputs', async () => {
    let called = 0;
    const db = { carTripLeg: { findFirst: async () => { called++; return { id: 'x', status: 'RETURNING', driverBackAtOfficeAt: null }; } } };
    assert.strictEqual(await vehicleHasOpenReturnLeg(db, null), false);
    assert.strictEqual(await driverHasOpenReturnLeg(db, undefined), false);
    assert.strictEqual(await requestHasOpenReturnLeg(db, null), false);
    assert.strictEqual(called, 0, 'no lookup for an empty id');
    // older unit harnesses have no carTripLeg delegate at all → false, no throw
    assert.strictEqual(await vehicleHasOpenReturnLeg({} as any, 'v1'), false);
    assert.strictEqual(await driverHasOpenReturnLeg(null, 'd1'), false);
    // a legacy mock that answers every findFirst with a non-leg row is not a hit
    const loose = { carTripLeg: { findFirst: async () => ({ seq: 3 }) } };
    assert.strictEqual(await vehicleHasOpenReturnLeg(loose as any, 'v1'), false);
  });

  await test('requestReturningLegState distinguishes none / normal swap / orphan swap', async () => {
    const legDb = (rows: any[]) => ({ carTripLeg: { findMany: async () => rows } });
    assert.strictEqual(await requestReturningLegState(legDb([]), 'r1'), 'none');
    assert.strictEqual(await requestReturningLegState(legDb([
      { id: 'l1', status: 'RETURNING', driverBackAtOfficeAt: null },
    ]), 'r1'), 'orphan');
    assert.strictEqual(await requestReturningLegState(legDb([
      { id: 'l1', status: 'RETURNING', driverBackAtOfficeAt: null },
      { id: 'l2', status: 'ASSIGNED', driverBackAtOfficeAt: null },
    ]), 'r1'), 'swap');
    assert.strictEqual(await requestReturningLegState(legDb([
      { id: 'l1', status: 'RETURNING', driverBackAtOfficeAt: new Date() },
    ]), 'r1'), 'none', 'Back at Office closes the returning state');
    assert.strictEqual(await requestReturningLegState({} as any, 'r1'), 'none');
    assert.strictEqual(await requestReturningLegState(null, 'r1'), 'none');
    const broken = { carTripLeg: { findMany: async () => { throw new Error('db down'); } } };
    assert.strictEqual(await requestReturningLegState(broken, 'r1'), 'swap', 'lookup error keeps the normal guard');
  });

  await test('open-leg helpers fail closed when the leg lookup throws', async () => {
    const db = { carTripLeg: { findFirst: async () => { throw new Error('db down'); } } };
    assert.strictEqual(await vehicleHasOpenReturnLeg(db, 'v1'), true);
    assert.strictEqual(await driverHasOpenReturnLeg(db, 'd1'), true);
    assert.strictEqual(await requestHasOpenReturnLeg(db, 'r1'), true);
  });

  // ------------------------------------------------------------ 3) real DB: schema
  let dbUrl: string | null = null;
  let ownDb = false;
  if (process.env.TEST_PG_URL) {
    ownDb = true;
    dbUrl = withDbName(process.env.TEST_PG_URL, `phase8_leg_${process.pid}`);
  } else if (process.env.DATABASE_URL) {
    dbUrl = process.env.DATABASE_URL;
  } else {
    const dockerUrl = pgUrlFromDocker();
    if (dockerUrl) {
      ownDb = true;
      dbUrl = withDbName(dockerUrl, `phase8_leg_${process.pid}`);
    }
  }
  if (!dbUrl) {
    if (DB_REQUIRED) {
      failures.push('real database required but unavailable: no TEST_PG_URL / DATABASE_URL');
      console.error('  FAIL real database required but unavailable');
    } else {
      console.log('  SKIP — no TEST_PG_URL / DATABASE_URL / reachable ams-test-db; real-DB schema tests not run');
    }
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) process.exit(1);
    return;
  }

  const dbName = dbUrl.slice(dbUrl.lastIndexOf('/') + 1).split('?')[0];
  const base = dbUrl.slice(0, dbUrl.lastIndexOf('/')) + '/postgres';
  let setup: any = null;
  let client: any = null;
  try {
    if (ownDb) {
      setup = new PrismaClient({ datasources: { db: { url: base } } });
      await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await setup.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      await setup.$disconnect();
      setup = null;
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

    const q = (sql: string): Promise<any[]> => client.$queryRawUnsafe(sql);
    const x = (sql: string) => client.$executeRawUnsafe(sql);
    const one = async (sql: string): Promise<any> => (await q(sql))[0];
    async function expectDbError(sql: string, re: RegExp): Promise<void> {
      let err: any = null;
      try {
        await x(sql);
      } catch (e) {
        err = e;
      }
      assert.ok(err, 'expected a database error');
      const s = `${err.message || ''} ${JSON.stringify(err.meta || {})}`;
      assert.ok(re.test(s), 'unexpected database error: ' + s);
    }

    // fixtures
    await x(`INSERT INTO "users" ("id","username","passwordHash","fullName","createdAt","updatedAt") ` +
      `VALUES ('${U}','phase8_user','x','Phase Eight',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    await x(`INSERT INTO "vehicles" ("id","vehicleNo","brandModel","createdAt","updatedAt") ` +
      `VALUES ('${V1}','PHASE8-CAR','Test Car',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    for (const [rid, doc] of [[R1, 'PHASE8-REQ-1'], [R2, 'PHASE8-REQ-2']] as const) {
      await x(`INSERT INTO "request_documents" ("id","docNumber","title","requesterId","createdAt","updatedAt") ` +
        `VALUES ('${rid}','${doc}','Phase 8 schema test','${U}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    }
    await x(`INSERT INTO "car_requests" ("id","requestId","destination","startDate","endDate","updatedAt") ` +
      `VALUES ('${CR1}','${R1}','Test destination',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    await x(`INSERT INTO "car_requests" ("id","requestId","destination","startDate","endDate","updatedAt") ` +
      `VALUES ('${CR2}','${R2}','Test destination 2',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    await x(`INSERT INTO "car_assignments" ("id","requestId","vehicleId","assignedById") ` +
      `VALUES ('${A1}','${R1}','${V1}','${U}')`);
    await x(`INSERT INTO "car_assignments" ("id","requestId","vehicleId","assignedById") ` +
      `VALUES ('${A2}','${R2}','${V1}','${U}')`);

    await test('migration adds nullable changeFromLegId, FK (SET NULL) and index', async () => {
      const col = await one(`SELECT data_type, is_nullable FROM information_schema.columns ` +
        `WHERE table_schema='public' AND table_name='car_trip_legs' AND column_name='changeFromLegId'`);
      assert.ok(col, 'changeFromLegId column missing');
      assert.strictEqual(col.data_type, 'uuid');
      assert.strictEqual(col.is_nullable, 'YES');
      const fk = await one(`SELECT confdeltype FROM pg_constraint WHERE conname='car_trip_legs_changeFromLegId_fkey'`);
      assert.ok(fk, 'changeFromLegId FK missing');
      assert.strictEqual(fk.confdeltype, 'n', 'FK must be ON DELETE SET NULL');
      const idx = await one(`SELECT indexname FROM pg_indexes WHERE schemaname='public' ` +
        `AND tablename='car_trip_legs' AND indexname='car_trip_legs_changeFromLegId_idx'`);
      assert.ok(idx, 'changeFromLegId index missing');
    });

    await test('status check accepts RETURNING on the old leg', async () => {
      await x(legSql(L1, R1, A1, 1, 'DEPARTED'));
      await x(legSql(L2, R1, A1, 2, 'RETURNING'));
      const row = await one(`SELECT status FROM "car_trip_legs" WHERE id='${L2}'`);
      assert.strictEqual(row.status, 'RETURNING');
    });

    await test('status check still rejects an unknown leg status', async () => {
      await expectDbError(legSql(id(2499), R1, A1, 9, 'BOGUS'), /status_check|check constraint/i);
    });

    await test('one-active-leg index still rejects a second active leg on the same request', async () => {
      // R1 already has L1 DEPARTED (active) and L2 RETURNING (not active)
      await expectDbError(legSql(id(2498), R1, A1, 8, 'ASSIGNED'), /one_active_per_request|duplicate key|already exists|23505/i);
    });

    await test('one active leg + one RETURNING leg are allowed while the old leg returns', async () => {
      await x(legSql(L4, R2, A2, 1, 'DEPARTED'));
      await x(`UPDATE "car_trip_legs" SET status='RETURNING' WHERE id='${L4}'`);
      await x(legSql(L5, R2, A2, 2, 'ASSIGNED'));
      const rows = await q(`SELECT id, status FROM "car_trip_legs" WHERE "requestId"='${R2}' ORDER BY seq`);
      assert.deepStrictEqual(rows.map((r: any) => r.status), ['RETURNING', 'ASSIGNED']);
    });

    await test('changeFromLegId links the new leg to the old leg and clears when the old leg is deleted', async () => {
      await x(`UPDATE "car_trip_legs" SET "changeFromLegId"='${L1}' WHERE id='${L2}'`);
      const before = await one(`SELECT "changeFromLegId" FROM "car_trip_legs" WHERE id='${L2}'`);
      assert.strictEqual(before.changeFromLegId, L1);
      await x(`DELETE FROM "car_trip_legs" WHERE id='${L1}'`);
      const after = await one(`SELECT "changeFromLegId" FROM "car_trip_legs" WHERE id='${L2}'`);
      assert.strictEqual(after.changeFromLegId, null);
    });

    await test('migration SQL re-applies idempotently', async () => {
      for (const stmt of splitSql(MIGRATION_SQL)) {
        await x(stmt);
      }
      const col = await one(`SELECT column_name FROM information_schema.columns ` +
        `WHERE table_schema='public' AND table_name='car_trip_legs' AND column_name='changeFromLegId'`);
      assert.ok(col, 'changeFromLegId column missing after re-apply');
      const st = await one(`SELECT status FROM "car_trip_legs" WHERE id='${L2}'`);
      assert.strictEqual(st.status, 'RETURNING');
    });
  } catch (e: any) {
    if (DB_REQUIRED) {
      failures.push('real database unavailable/failed: ' + (e?.message ?? e));
      console.error('  FAIL real database unavailable/failed: ' + (e?.message ?? e));
    } else {
      console.log('  SKIP — real database not available: ' + (e?.message ?? e));
    }
  } finally {
    try { await client?.$disconnect(); } catch { /* ignore */ }
    if (ownDb) {
      try {
        const drop = new PrismaClient({ datasources: { db: { url: base } } });
        await drop.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await drop.$disconnect();
      } catch { /* ignore */ }
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('FAILURES:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
