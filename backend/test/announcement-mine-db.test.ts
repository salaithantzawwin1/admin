/**
 * listMine page queries against a REAL Postgres (announcement-mine-db).
 *
 * The fake-Prisma suites (announcement-mine-pagination / -visibility /
 * -past-fifty / -list-order) cannot catch a raw-SQL type error: the
 * 2026-12-13 Testing 500 came from Postgres rejecting `uuid = text` bound
 * params in the $queryRaw page/count queries (fixed by explicit ::uuid /
 * ::text casts in e7f5cbf). This suite runs the REAL AnnouncementsService
 * against a throwaway database built from the same Prisma schema, so a
 * broken cast fails here, in the deploy gate, before Production ever sees it.
 *
 * How it gets a database:
 *  - DATABASE_URL set: use it as-is and clean up our rows.
 *  - TEST_PG_URL set (the deploy gate): it names the SERVER; the suite
 *    creates and drops its own throwaway database on it.
 *  - Neither: fall back to the ams-test-db container through docker exec.
 * With none of the above the suite SKIPS (printed, exit 0) so a laptop
 * without Postgres does not go red — UNLESS MINE_DB_REQUIRED=1 (set by the
 * deploy gate on every full run), in which case a missing database, a
 * failed connect/migrate, or a run that does not execute all 5 tests is a
 * FAILURE (exit 1). The gate fails closed: a skipped real-database suite
 * must never again pass silently into Production.
 *
 * Seeded rows use fixed UUIDs and are deleted in `finally`, so a rerun
 * against a shared database cannot stack duplicates.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/announcement-mine-db.test.ts
 */
const assert = require('assert');
const { execSync } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { AnnouncementsService } = require('../src/announcements/announcements.service');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  ok ' + name); })
    .catch((e: unknown) => { failures.push(name + ': ' + (e instanceof Error ? e.message : String(e))); console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.message : e)); });
}

// Fail-closed switch: the deploy gate sets MINE_DB_REQUIRED=1 on full runs.
// In required mode a skip is a failure; in laptop mode it stays a clean skip.
const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';
const EXPECTED_TESTS = 5;
function skipOrFail(reason: string): void {
  if (DB_REQUIRED) {
    console.error('  FAIL real database required but unavailable: ' + reason);
    console.log(`\n0 passed, 1 failed (required database missing)`);
    process.exit(1);
  }
  console.log('  SKIP — ' + reason + '; real-DB suite not run');
  console.log(`\n0 passed, 0 failed (skipped)`);
}

const RUN = 'dbtest' + process.pid;
const ADMIN = '00000000-0000-4000-8000-00000000a001';
const EMP = '00000000-0000-4000-8000-00000000a002';
const DEPT = '00000000-0000-4000-8000-00000000a003';
const BRANCH = '00000000-0000-4000-8000-00000000a004';
const ROLE_ID = '00000000-0000-4000-8000-00000000a005';
const EMPLOYEE_ID = '00000000-0000-4000-8000-00000000a006';
const ids: string[] = [];
const ann = (n: number) => '00000000-0000-4000-8000-00000000b0' + String(n).padStart(2, '0');
const HOUR = 3600_000;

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

async function main() {
  console.log('announcement mine listMine — real database');

  let dbUrl: string | null = process.env.DATABASE_URL || process.env.TEST_PG_URL || null;
  // TEST_PG_URL names the SERVER (base db); the suite owns its throwaway DB on
  // it, so migrate deploy creates the schema and teardown drops the DB.
  let ownDb = !!process.env.TEST_PG_URL && !process.env.DATABASE_URL;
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
      // Project prisma CLI (node_modules), never npx: npx fetches the latest
      // major, whose schema rules reject this project's datasource block.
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
  const svc: any = new AnnouncementsService(client, {}, {}, {}, {}, {});
  const actor = { userId: EMP, username: RUN };
  let failCount = 0;
  try {
    // Clean any leftovers from an interrupted run (fixed UUIDs).
    await client.announcementRead.deleteMany({ where: { userId: EMP } }).catch(() => {});
    await client.announcementTarget.deleteMany({ where: { announcementId: { in: ids.concat([ann(1), ann(2), ann(3), ann(4), ann(5), ann(6), ann(7), ann(8), ann(9)]) } } }).catch(() => {});
    await client.announcement.deleteMany({ where: { id: { in: [ann(1), ann(2), ann(3), ann(4), ann(5), ann(6), ann(7), ann(8), ann(9)] } } }).catch(() => {});
    await client.userRole.deleteMany({ where: { userId: EMP } }).catch(() => {});
    await client.employee.deleteMany({ where: { id: EMPLOYEE_ID } }).catch(() => {});
    await client.user.deleteMany({ where: { id: { in: [ADMIN, EMP] } } }).catch(() => {});
    await client.role.deleteMany({ where: { id: ROLE_ID } }).catch(() => {});
    await client.department.deleteMany({ where: { id: DEPT } }).catch(() => {});
    await client.branch.deleteMany({ where: { id: BRANCH } }).catch(() => {});

    await client.user.createMany({ data: [
      { id: ADMIN, username: RUN + '-admin', passwordHash: 'x', fullName: 'DB Admin' },
      { id: EMP, username: RUN + '-emp', passwordHash: 'x', fullName: 'DB Employee' },
    ] });
    await client.branch.create({ data: { id: BRANCH, code: RUN + '-BR', name: 'DB Branch' } });
    await client.department.create({ data: { id: DEPT, code: RUN + '-DEPT', name: 'DB Dept', branchId: BRANCH } });
    await client.employee.create({ data: { id: EMPLOYEE_ID, employeeNo: RUN + '-E1', fullName: 'DB Employee', userId: EMP, departmentId: DEPT, branchId: BRANCH } });
    await client.role.create({ data: { id: ROLE_ID, name: 'FINANCE' } });
    await client.userRole.create({ data: { userId: EMP, roleId: ROLE_ID } });

    const mk = async (n: number, over: any, target: any) => {
      const id = ann(n); ids.push(id);
      await client.announcement.create({ data: {
        id, code: `ANN-DB-${RUN}-${n}`, title: `DB notice ${n}`, content: '<p>x</p>',
        category: 'GENERAL', status: 'PUBLISHED', createdById: ADMIN,
        publishAt: new Date(now.getTime() - (10 - n) * HOUR), ...over,
      } });
      await client.announcementTarget.create({ data: { announcementId: id, ...target } });
    };
    // F8 set (all visible to EMP): newest is a plain read one; the needs-ack
    // is the oldest; two unread sit between. Expected F8 order top->bottom:
    // needsAck(1) > unread-new(3) > unread-old(2) > read-new(4) ; pinned(5) first.
    await mk(1, { requiresAck: true }, { targetType: 'EMPLOYEE', targetId: EMP, targetLabel: 'DB Employee' });
    await mk(2, {}, { targetType: 'DEPARTMENT', targetId: DEPT, targetLabel: 'DB Dept' });
    await mk(3, {}, { targetType: 'ROLE', targetId: 'FINANCE', targetLabel: 'FINANCE' });
    await mk(4, {}, { targetType: 'ALL', targetLabel: 'Everyone' });
    await mk(5, { pinnedAt: new Date(now.getTime() - 2 * HOUR) }, { targetType: 'BRANCH', targetId: BRANCH, targetLabel: 'DB Branch' });
    // hidden: draft / future / expired / other-employee — must stay out of page AND total
    await mk(6, { status: 'DRAFT' }, { targetType: 'EMPLOYEE', targetId: EMP, targetLabel: 'DB Employee' });
    await mk(7, { publishAt: new Date(now.getTime() + 24 * HOUR) }, { targetType: 'EMPLOYEE', targetId: EMP, targetLabel: 'DB Employee' });
    await mk(8, { endAt: new Date(now.getTime() - HOUR) }, { targetType: 'EMPLOYEE', targetId: EMP, targetLabel: 'DB Employee' });
    await mk(9, {}, { targetType: 'EMPLOYEE', targetId: ADMIN, targetLabel: 'DB Admin' });
    await client.announcementRead.create({ data: { announcementId: ann(4), userId: EMP } });

    await test('raw page+count queries run against Postgres (no 42883 type error)', async () => {
      const r = await svc.listMine(actor, 1, 50);
      assert.ok(r && Array.isArray(r.items), 'envelope returned');
      assert.strictEqual(r.total, 5, 'total counts only visible: EMP+DEPT+ROLE+ALL+BRANCH');
    });

    await test('F8 order across pages: pinned, needs-ack, unread newest, read', async () => {
      const p1 = await svc.listMine(actor, 1, 2);
      const p2 = await svc.listMine(actor, 2, 2);
      const p3 = await svc.listMine(actor, 3, 2);
      const order = [...p1.items, ...p2.items, ...p3.items].map((a: any) => a.id);
      assert.deepStrictEqual(order, [ann(5), ann(1), ann(3), ann(2), ann(4)],
        'pinned first, then needs-ack, unread newest-first, read last');
      assert.strictEqual(p1.total, 5); assert.strictEqual(p2.total, 5); assert.strictEqual(p3.total, 5);
    });

    await test('card shape + read flags come from the real includes', async () => {
      const r = await svc.listMine(actor, 1, 5);
      const byId = Object.fromEntries(r.items.map((a: any) => [a.id, a]));
      assert.strictEqual(byId[ann(4)].read, true, 'ann-4 read');
      assert.strictEqual(byId[ann(1)].read, false, 'ann-1 unread');
      assert.strictEqual(byId[ann(1)].acked, null);
      assert.ok(byId[ann(5)].pinnedAt, 'pinnedAt travels with the row');
      assert.strictEqual(byId[ann(2)].createdBy, 'DB Admin');
    });

    await test('page past the end is empty but keeps the whole total', async () => {
      const r = await svc.listMine(actor, 99, 5);
      assert.strictEqual(r.items.length, 0);
      assert.strictEqual(r.total, 5);
      assert.strictEqual(r.page, 99);
    });

    await test('dept/branch/role params bind as text without a type error', async () => {
      // EMP has dept+branch+role: ann-2 (DEPT), ann-3 (ROLE), ann-5 (BRANCH)
      // all surfaced above; a wrong ::uuid cast on targetId would 500 here.
      const r = await svc.listMine(actor, 1, 50);
      const seen = r.items.map((a: any) => a.id);
      for (const n of [2, 3, 5]) assert.ok(seen.includes(ann(n)), `ann-${n} visible via its audience`);
    });
  } catch (e: any) {
    failCount++;
    failures.push('seed/setup: ' + (e?.message ?? e));
    console.error('  FAIL seed/setup\n    ' + (e?.stack ?? e));
  } finally {
    // Clean our rows; drop the throwaway DB when we own it.
    try {
      await client.announcementRead.deleteMany({ where: { userId: EMP } });
      await client.announcementTarget.deleteMany({ where: { announcementId: { in: ids } } });
      await client.announcement.deleteMany({ where: { id: { in: ids } } });
      await client.userRole.deleteMany({ where: { userId: EMP } });
      await client.employee.deleteMany({ where: { id: EMPLOYEE_ID } });
      await client.user.deleteMany({ where: { id: { in: [ADMIN, EMP] } } });
      await client.role.deleteMany({ where: { id: ROLE_ID } });
      await client.department.deleteMany({ where: { id: DEPT } });
      await client.branch.deleteMany({ where: { id: BRANCH } });
    } catch { /* best effort */ }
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

  failCount += failures.length ? 1 : 0;
  if (DB_REQUIRED && failures.length === 0 && passed !== EXPECTED_TESTS) {
    failures.push(`expected ${EXPECTED_TESTS} tests to run, ran ${passed}`);
    console.error(`  FAIL required suite ran ${passed} of ${EXPECTED_TESTS} tests`);
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
