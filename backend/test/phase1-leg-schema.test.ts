/**
 * Plan §17.6 Phase 1A — additive schema for car_trip_legs / trip_change_logs.
 *
 * Runs against a REAL throwaway Postgres (same pattern as announcement-mine-db):
 * applies every migration with `prisma migrate deploy`, then checks the DDL,
 * constraints, cascades/set-null behavior, idempotent re-apply and that old
 * 1:1 car_assignments/car_trips compatibility constraints still work.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase1-leg-schema.test.ts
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
      console.log('  ok ' + name);
    })
    .catch((e: unknown) => {
      failures.push(name + ': ' + (e instanceof Error ? e.message : String(e)));
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.stack ?? e.message : e));
    });
}

// The deploy gate sets MINE_DB_REQUIRED=1 on full runs: a skip is a failure.
const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 16;
function skipOrFail(reason: string): void {
  if (DB_REQUIRED) {
    console.error('  FAIL real database required but unavailable: ' + reason);
    console.log('\n0 passed, 1 failed (required database missing)');
    process.exit(1);
  }
  console.log('  SKIP — ' + reason + '; real-DB suite not run');
  console.log('\n0 passed, 0 failed (skipped)');
}

const MIGRATION_FILE = path.resolve(
  __dirname,
  '../prisma/migrations/20261224120000_phase1a_car_trip_legs/migration.sql',
);
const MIGRATION_SQL = fs.readFileSync(MIGRATION_FILE, 'utf8');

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

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const U = id(1001);
const V1 = id(1002);
const R1 = id(1101);
const R2 = id(1102);
const R3 = id(1103);
const R4 = id(1104);
const CR1 = id(1201);
const A1 = id(1301);
const A2 = id(1302);
const A3 = id(1303);
const A5 = id(1305);
const L1 = id(1401);
const L2 = id(1402);
const L3 = id(1403);
const L7 = id(1407);
const L8 = id(1408);
const T1 = id(1501);
const E1 = id(1601);
const E2 = id(1602);
const C1 = id(1701);
const C2 = id(1702);
const C3 = id(1703);

function legSql(legId: string, requestId: string, assignmentId: string, seq: number, status: string): string {
  return `INSERT INTO "car_trip_legs" ("id","requestId","assignmentId","seq","status","vehicleId","assignedById") ` +
    `VALUES ('${legId}','${requestId}','${assignmentId}',${seq},'${status}','${V1}','${U}')`;
}

async function main() {
  console.log('\n-- Plan §17.6 Phase 1A schema --');

  let dbUrl: string | null = null;
  let ownDb = false;
  if (process.env.TEST_PG_URL) {
    ownDb = true;
    dbUrl = withDbName(process.env.TEST_PG_URL, `phase1_schema_${process.pid}`);
  } else if (process.env.DATABASE_URL) {
    dbUrl = process.env.DATABASE_URL;
  } else {
    const dockerUrl = pgUrlFromDocker();
    if (dockerUrl) {
      ownDb = true;
      dbUrl = withDbName(dockerUrl, `phase1_schema_${process.pid}`);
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

  // ---------------------------------------------------------------- fixtures
  await x(`INSERT INTO "users" ("id","username","passwordHash","fullName","createdAt","updatedAt") ` +
    `VALUES ('${U}','phase1_schema_user','x','Phase One',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  await x(`INSERT INTO "vehicles" ("id","vehicleNo","brandModel","createdAt","updatedAt") ` +
    `VALUES ('${V1}','PHASE1-SCHEMA-CAR','Test Car',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  for (const [rid, doc] of [[R1, 'PHASE1-SCHEMA-1'], [R2, 'PHASE1-SCHEMA-2'], [R3, 'PHASE1-SCHEMA-3'], [R4, 'PHASE1-SCHEMA-4']] as const) {
    await x(`INSERT INTO "request_documents" ("id","docNumber","title","requesterId","createdAt","updatedAt") ` +
      `VALUES ('${rid}','${doc}','Phase 1 schema test','${U}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  }
  await x(`INSERT INTO "car_requests" ("id","requestId","destination","startDate","endDate","updatedAt") ` +
    `VALUES ('${CR1}','${R1}','Test destination',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  for (const [aid, rid] of [[A1, R1], [A2, R2], [A3, R3]] as const) {
    await x(`INSERT INTO "car_assignments" ("id","requestId","vehicleId","assignedById") ` +
      `VALUES ('${aid}','${rid}','${V1}','${U}')`);
  }

  // ---------------------------------------------------------------- tests
  await test('migration creates car_trip_legs and trip_change_logs with nullable links', async () => {
    const tables = (await q(`SELECT table_name FROM information_schema.tables ` +
      `WHERE table_schema='public' AND table_name IN ('car_trip_legs','trip_change_logs') ORDER BY 1`))
      .map((r: any) => r.table_name);
    assert.deepStrictEqual(tables, ['car_trip_legs', 'trip_change_logs']);
    const cols = async (tbl: string): Promise<string[]> =>
      (await q(`SELECT column_name FROM information_schema.columns ` +
        `WHERE table_schema='public' AND table_name='${tbl}'`)).map((r: any) => r.column_name);
    const legCols = await cols('car_trip_legs');
    for (const c of [
      'id', 'requestId', 'carRequestId', 'assignmentId', 'seq', 'status', 'vehicleId', 'driverId',
      'assignedById', 'assignedAt', 'tripInstruction', 'releasedAt', 'driverNotedAt', 'driverArrivedAt',
      'driverBackAtOfficeAt', 'estimatedReturnAt', 'requesterDelayUntil', 'requesterDelayMinutes',
      'requesterDelayAskedAt', 'requesterArrivedAt', 'requesterReadyAt', 'requesterEtaCardSentAt',
      'startOdoKm', 'startOdoPhoto', 'startOdoAt', 'endOdoKm', 'endOdoPhoto', 'endOdoAt',
      'pendingOdoStage', 'pendingOdoPhoto', 'pendingOdoFileId', 'pendingOdoKm', 'pendingOdoAt',
      'odoReadKm', 'odoReadAt', 'odoReadSource', 'odoReadConfidence', 'odoCheckedAt',
      'telegramMessageId', 'replacedFromLegId', 'createdAt', 'updatedAt',
    ]) assert.ok(legCols.includes(c), 'car_trip_legs missing column ' + c);
    const logCols = await cols('trip_change_logs');
    for (const c of [
      'id', 'requestId', 'assignmentId', 'legId', 'oldLegId', 'newLegId', 'changeType',
      'actorId', 'actorName', 'reason', 'before', 'after', 'createdAt',
    ]) assert.ok(logCols.includes(c), 'trip_change_logs missing column ' + c);
    assert.ok((await cols('car_assignments')).includes('activeLegId'));
    assert.ok((await cols('car_trips')).includes('legId'));
    assert.ok((await cols('car_expenses')).includes('legId'));
  });

  await test('foreign keys and indexes exist (including one-active partial unique)', async () => {
    const fks = (await q(`SELECT conname FROM pg_constraint WHERE contype='f' AND conrelid IN (` +
      `'"car_trip_legs"'::regclass,'"trip_change_logs"'::regclass,'"car_assignments"'::regclass,` +
      `'"car_trips"'::regclass,'"car_expenses"'::regclass)`)).map((r: any) => r.conname);
    for (const c of [
      'car_trip_legs_requestId_fkey', 'car_trip_legs_carRequestId_fkey', 'car_trip_legs_assignmentId_fkey',
      'car_trip_legs_vehicleId_fkey', 'car_trip_legs_driverId_fkey', 'car_trip_legs_assignedById_fkey',
      'car_trip_legs_replacedFromLegId_fkey', 'trip_change_logs_requestId_fkey',
      'trip_change_logs_assignmentId_fkey', 'trip_change_logs_legId_fkey',
      'trip_change_logs_oldLegId_fkey', 'trip_change_logs_newLegId_fkey',
      'car_assignments_activeLegId_fkey', 'car_trips_legId_fkey', 'car_expenses_legId_fkey',
    ]) assert.ok(fks.includes(c), 'missing FK ' + c);
    const idx = (await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'`));
    const names = idx.map((r: any) => r.indexname);
    for (const c of [
      'car_trip_legs_one_active_per_request', 'car_trip_legs_assignmentId_seq_key',
      'car_trip_legs_requestId_status_idx', 'car_trip_legs_vehicleId_idx', 'car_trip_legs_driverId_idx',
      'car_assignments_activeLegId_idx', 'car_trips_legId_idx', 'car_expenses_legId_idx',
      'trip_change_logs_requestId_createdAt_idx', 'trip_change_logs_legId_idx',
      'trip_change_logs_changeType_createdAt_idx',
    ]) assert.ok(names.includes(c), 'missing index ' + c);
    const partial = idx.find((r: any) => r.indexname === 'car_trip_legs_one_active_per_request');
    assert.ok(/UNIQUE/i.test(partial.indexdef) && /WHERE/i.test(partial.indexdef), 'partial unique index definition wrong');
  });

  await test('re-applying migration SQL is idempotent', async () => {
    const stmts = splitSql(MIGRATION_SQL);
    assert.ok(stmts.length >= 15, 'expected the full migration statement list, got ' + stmts.length);
    for (const s of stmts) await x(s);
    const t = await countOf(`SELECT count(*)::int AS n FROM information_schema.tables ` +
      `WHERE table_schema='public' AND table_name IN ('car_trip_legs','trip_change_logs')`);
    assert.strictEqual(t, 2);
    const legs = await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs"`);
    assert.strictEqual(legs, 0);
  });

  await test('insert one ACTIVE leg is accepted', async () => {
    await x(legSql(L1, R1, A1, 1, 'ASSIGNED'));
    const n = await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE id='${L1}'`);
    assert.strictEqual(n, 1);
  });

  await test('second ACTIVE leg for the same request is rejected', async () => {
    await expectDbError(legSql(L2, R1, A1, 2, 'READY'), /23505|unique|duplicate key/i);
  });

  await test('terminalize first then second ACTIVE leg is accepted', async () => {
    await x(`UPDATE "car_trip_legs" SET "status"='RELEASED', "releasedAt"=CURRENT_TIMESTAMP WHERE id='${L1}'`);
    await x(legSql(L2, R1, A1, 2, 'READY'));
    const n = await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE id='${L2}'`);
    assert.strictEqual(n, 1);
  });

  await test('two terminal legs on the same request are accepted', async () => {
    await x(legSql(L3, R1, A1, 3, 'COMPLETED'));
    const n = await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" ` +
      `WHERE "requestId"='${R1}' AND "status" IN ('RELEASED','COMPLETED','CANCELLED')`);
    assert.strictEqual(n, 2);
  });

  await test('duplicate (assignmentId, seq) is rejected', async () => {
    await expectDbError(legSql(id(1404), R1, A1, 1, 'COMPLETED'), /23505|unique|duplicate key/i);
  });

  await test('invalid status is rejected by CHECK', async () => {
    await expectDbError(legSql(id(1405), R1, A1, 4, 'BOGUS'), /23514|check constraint/i);
  });

  await test('invalid seq 0 is rejected by CHECK', async () => {
    await expectDbError(legSql(id(1406), R1, A1, 0, 'COMPLETED'), /23514|check constraint/i);
  });

  await test('deleting a leg nulls activeLegId, trip legId, expense legId and change-log refs', async () => {
    await x(`UPDATE "car_assignments" SET "activeLegId"='${L2}' WHERE id='${A1}'`);
    await x(`INSERT INTO "car_trips" ("id","assignmentId","legId","updatedAt") ` +
      `VALUES ('${T1}','${A1}','${L2}',CURRENT_TIMESTAMP)`);
    await x(`INSERT INTO "car_expenses" ("id","tripId","legId","vehicleId","type","amount","createdById") ` +
      `VALUES ('${E1}','${T1}','${L2}','${V1}','FUEL',10,'${U}')`);
    await x(`INSERT INTO "car_expenses" ("id","tripId","legId","vehicleId","type","amount","createdById") ` +
      `VALUES ('${E2}',NULL,NULL,'${V1}','FUEL',20,'${U}')`);
    await x(`INSERT INTO "trip_change_logs" ("id","requestId","assignmentId","legId","oldLegId","newLegId","changeType") ` +
      `VALUES ('${C1}','${R1}','${A1}','${L2}','${L1}','${L2}','TEST')`);
    await x(`DELETE FROM "car_trip_legs" WHERE id='${L2}'`);
    assert.strictEqual((await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id='${A1}'`)).activeLegId, null);
    assert.strictEqual((await one(`SELECT "legId" FROM "car_trips" WHERE id='${T1}'`)).legId, null);
    assert.strictEqual((await one(`SELECT "legId" FROM "car_expenses" WHERE id='${E1}'`)).legId, null);
    assert.strictEqual((await one(`SELECT "legId" FROM "car_expenses" WHERE id='${E2}'`)).legId, null);
    const log = await one(`SELECT "legId","oldLegId","newLegId" FROM "trip_change_logs" WHERE id='${C1}'`);
    assert.strictEqual(log.legId, null);
    assert.strictEqual(log.oldLegId, L1, 'ref to a different leg must stay');
    assert.strictEqual(log.newLegId, null);
  });

  await test('deleting a request cascades its legs and change logs', async () => {
    await x(legSql(L7, R2, A2, 1, 'ASSIGNED'));
    await x(`INSERT INTO "trip_change_logs" ("id","requestId","assignmentId","legId","changeType") ` +
      `VALUES ('${C2}','${R2}','${A2}','${L7}','TEST')`);
    await x(`DELETE FROM "request_documents" WHERE id='${R2}'`);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "requestId"='${R2}'`), 0);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "trip_change_logs" WHERE "requestId"='${R2}'`), 0);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_assignments" WHERE "requestId"='${R2}'`), 0);
  });

  await test('deleting an assignment cascades legs and sets change-log FKs null', async () => {
    await x(legSql(L8, R3, A3, 1, 'ASSIGNED'));
    await x(`INSERT INTO "trip_change_logs" ("id","requestId","assignmentId","legId","changeType") ` +
      `VALUES ('${C3}','${R3}','${A3}','${L8}','TEST')`);
    await x(`DELETE FROM "car_assignments" WHERE id='${A3}'`);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId"='${A3}'`), 0);
    const log = await one(`SELECT "assignmentId","legId" FROM "trip_change_logs" WHERE id='${C3}'`);
    assert.ok(log, 'change log must stay after assignment delete');
    assert.strictEqual(log.assignmentId, null);
    assert.strictEqual(log.legId, null);
  });

  await test('old 1:1 unique constraints still reject duplicate assignment/trip', async () => {
    await expectDbError(
      `INSERT INTO "car_assignments" ("id","requestId","vehicleId","assignedById") ` +
      `VALUES ('${id(1304)}','${R1}','${V1}','${U}')`,
      /23505|unique|duplicate key/i);
    await expectDbError(
      `INSERT INTO "car_trips" ("id","assignmentId","updatedAt") ` +
      `VALUES ('${id(1502)}','${A1}',CURRENT_TIMESTAMP)`,
      /23505|unique|duplicate key/i);
  });

  await test('old car_requests -> request_documents -> assignment query still works', async () => {
    const row = await one(`SELECT a.id AS "assignmentId" FROM "request_documents" d ` +
      `JOIN "car_requests" cr ON cr."requestId"=d.id ` +
      `JOIN "car_assignments" a ON a."requestId"=d.id WHERE d.id='${R1}'`);
    assert.ok(row, 'query must return the assignment');
    assert.strictEqual(row.assignmentId, A1);
  });

  await test('old-style inserts work without new columns (links stay null until backfill)', async () => {
    await x(`INSERT INTO "car_assignments" ("id","requestId","vehicleId","assignedById") ` +
      `VALUES ('${A5}','${R4}','${V1}','${U}')`);
    await x(`INSERT INTO "car_trips" ("id","assignmentId","updatedAt") ` +
      `VALUES ('${id(1505)}','${A5}',CURRENT_TIMESTAMP)`);
    const a = await one(`SELECT "activeLegId" FROM "car_assignments" WHERE id='${A5}'`);
    const t = await one(`SELECT "legId" FROM "car_trips" WHERE id='${id(1505)}'`);
    assert.strictEqual(a.activeLegId, null);
    assert.strictEqual(t.legId, null);
    assert.strictEqual(await countOf(`SELECT count(*)::int AS n FROM "car_trip_legs" WHERE "assignmentId"='${A5}'`), 0);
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
      await c2.$executeRawUnsafe(`DELETE FROM "car_expenses" WHERE "createdById"='${U}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "request_documents" WHERE id IN ('${R1}','${R2}','${R3}','${R4}')`);
      await c2.$executeRawUnsafe(`DELETE FROM "vehicles" WHERE id='${V1}'`);
      await c2.$executeRawUnsafe(`DELETE FROM "users" WHERE id='${U}'`);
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

main().catch((e) => {
  console.error('suite crashed:', e);
  process.exit(1);
});
